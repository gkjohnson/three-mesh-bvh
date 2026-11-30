/** @import { StructTypeNode } from 'three/webgpu' */
/** @import { BVHComputeData } from '../BVHComputeData.js' */
import { DataUtils, Vector3, Vector4 } from 'three';
import { BYTES_PER_NODE, UINT32_PER_NODE } from '../../core/Constants.js';
import { IS_LEAF } from '../../core/utils/nodeBufferUtils.js';

// The GPU node is four wide and 64 bytes: the minimum of the bounds of its children, a word with
// the exponent of the quantization step of each axis, then the bounds of each child quantized to 8
// bits per axis relative to them, as in "Efficient Incoherent Ray Traversal on GPUs Through
// Compressed Wide BVHs" by Ylitie et al. A word holds one side of the four children: the minimums on
// x, y and z, then the maximums. An unused child has a minimum above its maximum.
// The children follow as four low words and four 16 bit high words. A child is 2 bits of kind, then
// its node index, its first triangle and triangle count, or its BLAS entry node and object index.
export const GPU_BYTES_PER_NODE = 64;
const GPU_UINT32_PER_NODE = GPU_BYTES_PER_NODE / 4;
const EXPONENTS_OFFSET = 3;
const BOUNDS_OFFSET = 4;
const CHILD_LOW_OFFSET = 10;
const CHILD_HIGH_OFFSET = 14;
const NODE_KIND = 0;
const LEAF_KIND = 2;
const TLAS_LEAF_KIND = 3;

// the traversal stack keeps a node index in 24 bits
const MAX_NODE_COUNT = 2 ** 24;

// scratch
const _def = /* @__PURE__ */ new Vector4();
const _vec = /* @__PURE__ */ new Vector4();
const _position = /* @__PURE__ */ new Vector3();
const _defArray = [ 0, 0, 0, 0 ];
const _morphOffset = [ 0, 0, 0, 0 ];

const _child = { kind: 0, index: 0, data: 0 };

// Returns how the binary tree of a root collapses into wide nodes with the lowest surface area
// heuristic cost, which is the total surface area of the wide nodes, following "Efficient
// Incoherent Ray Traversal on GPUs Through Compressed Wide BVHs" by Ylitie et al. Entry
// "4 * node + k - 1" is how many of the "k" child slots given to a node go to its left child, with
// the rest going to its right child, or 0 if the node takes one slot as a wide node of its own.
// Entry "4 * node" is the split of the four slots of the node as a wide node.
const _collapseCache = /* @__PURE__ */ new WeakMap();
function getCollapse( root ) {

	// cached so a tree packs into the same nodes after a refit changes its bounds
	if ( _collapseCache.has( root ) ) {

		return _collapseCache.get( root );

	}

	const rootU16 = new Uint16Array( root );
	const rootU32 = new Uint32Array( root );
	const rootF32 = new Float32Array( root );
	const nodeCount = root.byteLength / BYTES_PER_NODE;
	const cost = new Float32Array( 4 * nodeCount );
	const collapse = new Uint8Array( 4 * nodeCount );

	// children follow their parent in the buffer so they are visited first
	for ( let node = nodeCount - 1; node >= 0; node -- ) {

		const n32 = node * UINT32_PER_NODE;
		if ( IS_LEAF( n32 * 2, rootU16 ) ) continue;

		// the cost of giving the children of the node "k" slots between them
		const n4 = 4 * node;
		const l4 = 4 * ( node + 1 );
		const r4 = 4 * ( node + rootU32[ n32 + 6 ] );
		for ( let k = 2; k <= 4; k ++ ) {

			cost[ n4 + k - 1 ] = Infinity;
			for ( let i = 1; i < k; i ++ ) {

				const c = cost[ l4 + i - 1 ] + cost[ r4 + k - i - 1 ];
				if ( c < cost[ n4 + k - 1 ] ) {

					cost[ n4 + k - 1 ] = c;
					collapse[ n4 + k - 1 ] = i;

				}

			}

		}

		// the cost of the node as a wide node
		const dx = rootF32[ n32 + 3 ] - rootF32[ n32 ];
		const dy = rootF32[ n32 + 4 ] - rootF32[ n32 + 1 ];
		const dz = rootF32[ n32 + 5 ] - rootF32[ n32 + 2 ];
		cost[ n4 ] = dx * dy + dy * dz + dz * dx + cost[ n4 + 3 ];
		collapse[ n4 ] = collapse[ n4 + 3 ];

		// use fewer of the slots where that costs less
		for ( let k = 2; k <= 4; k ++ ) {

			if ( cost[ n4 + k - 2 ] <= cost[ n4 + k - 1 ] ) {

				cost[ n4 + k - 1 ] = cost[ n4 + k - 2 ];
				collapse[ n4 + k - 1 ] = k === 2 ? 0 : collapse[ n4 + k - 2 ];

			}

		}

	}

	_collapseCache.set( root, collapse );
	return collapse;

}

// Writes the source nodes of the children of the wide node replacing "node" to "slots", and - 1 to
// the unused slots. A leaf "node" becomes the only child.
function collapseNode( rootU16, rootU32, collapse, node, slots ) {

	let count = 0;
	slots.fill( - 1 );
	if ( IS_LEAF( node * UINT32_PER_NODE * 2, rootU16 ) ) {

		slots[ 0 ] = node;

	} else {

		fill( node, 4, collapse[ 4 * node ] );

	}

	function fill( node, k, leftSlots ) {

		if ( leftSlots === 0 ) {

			slots[ count ++ ] = node;
			return;

		}

		for ( let i = 0; i < 2; i ++ ) {

			const child = i === 0 ? node + 1 : node + rootU32[ node * UINT32_PER_NODE + 6 ];
			const childSlots = i === 0 ? leftSlots : k - leftSlots;
			const isSlot = childSlots === 1 || IS_LEAF( child * UINT32_PER_NODE * 2, rootU16 );
			fill( child, childSlots, isSlot ? 0 : collapse[ 4 * child + childSlots - 1 ] );

		}

	}

}

/**
 * Returns the number of wide nodes the subtree of binary node "node" packs into and the number of
 * stack entries needed to traverse them, which is one per node above the child being traversed with
 * more than one child, since a node is pushed only when other children remain to traverse.
 *
 * @private
 * @param {ArrayBuffer} root - A single BVH root's packed node buffer.
 * @param {number} [node=0] - Node index of the subtree root.
 * @returns {{nodeCount:number,stackDepth:number}}
 */
export function getPackedSubtreeInfo( root, node = 0 ) {

	const rootU16 = new Uint16Array( root );
	const rootU32 = new Uint32Array( root );
	const collapse = getCollapse( root );
	let nodeCount = 0;
	const stackDepth = visit( node );
	return { nodeCount, stackDepth };

	function visit( node ) {

		const slots = [ 0, 0, 0, 0 ];
		collapseNode( rootU16, rootU32, collapse, node, slots );
		nodeCount ++;

		let stackDepth = 0;
		let childCount = 0;
		for ( let i = 0; i < 4; i ++ ) {

			const child = slots[ i ];
			if ( child === - 1 ) continue;

			childCount ++;
			if ( ! IS_LEAF( child * UINT32_PER_NODE * 2, rootU16 ) ) {

				stackDepth = Math.max( stackDepth, visit( child ) );

			}

		}

		return stackDepth + ( childCount > 1 ? 1 : 0 );

	}

}

// Packs the subtree of binary node "node" into wide nodes written depth first from node index
// "nodeWriteOffset". "getLeaf( child, target )" sets the kind, index and data of a leaf child. Pass
// null to write only the bounds and leave the child data in place.
function packNodes( root, node, nodeWriteOffset, target, getLeaf ) {

	const targetU32 = new Uint32Array( target );
	const targetF32 = new Float32Array( target );
	const rootU16 = new Uint16Array( root );
	const rootU32 = new Uint32Array( root );
	const rootF32 = new Float32Array( root );
	const collapse = getCollapse( root );
	visit( node );

	function visit( node ) {

		if ( nodeWriteOffset >= MAX_NODE_COUNT ) {

			throw new Error( 'packBVHBufferUtils: The BVH exceeds the limit of 2 ** 24 nodes.' );

		}

		const index = nodeWriteOffset ++;
		const n32 = index * GPU_UINT32_PER_NODE;
		const slots = [ 0, 0, 0, 0 ];
		collapseNode( rootU16, rootU32, collapse, node, slots );

		// the leaf of an empty bvh has no bounds and is left unused
		for ( let i = 0; i < 4; i ++ ) {

			const s32 = slots[ i ] * UINT32_PER_NODE;
			if ( slots[ i ] !== - 1 && rootF32[ s32 ] > rootF32[ s32 + 3 ] ) {

				slots[ i ] = - 1;

			}

		}

		let exponents = 0;
		for ( let c = 0; c < 3; c ++ ) {

			let min = Infinity;
			let max = - Infinity;
			for ( let i = 0; i < 4; i ++ ) {

				if ( slots[ i ] === - 1 ) continue;

				const s32 = slots[ i ] * UINT32_PER_NODE;
				min = Math.min( min, rootF32[ s32 + c ] );
				max = Math.max( max, rootF32[ s32 + c + 3 ] );

			}

			if ( min > max ) {

				min = max = 0;

			}

			// the smallest power of two step that spans the children in 255 steps as the GPU computes it
			let exponent = Math.max( Math.ceil( Math.log2( ( max - min ) / 255 ) ), - 126 );
			while ( Math.fround( min + 255 * 2 ** exponent ) < max ) {

				exponent ++;

			}

			// round the bounds of each child outwards so they still contain it
			const step = 2 ** exponent;
			let quantizedMin = 0;
			let quantizedMax = 0;
			for ( let i = 0; i < 4; i ++ ) {

				let qMin = 255;
				let qMax = 0;
				if ( slots[ i ] !== - 1 ) {

					const s32 = slots[ i ] * UINT32_PER_NODE;
					const childMin = rootF32[ s32 + c ];
					const childMax = rootF32[ s32 + c + 3 ];
					qMin = Math.min( Math.floor( ( childMin - min ) / step ), 255 );
					qMax = Math.max( Math.ceil( ( childMax - min ) / step ), 0 );
					while ( Math.fround( min + qMin * step ) > childMin ) qMin --;
					while ( Math.fround( min + qMax * step ) < childMax ) qMax ++;

				}

				quantizedMin |= qMin << ( 8 * i );
				quantizedMax |= qMax << ( 8 * i );

			}

			targetF32[ n32 + c ] = min;
			targetU32[ n32 + BOUNDS_OFFSET + c ] = quantizedMin;
			targetU32[ n32 + BOUNDS_OFFSET + 3 + c ] = quantizedMax;
			exponents |= ( exponent + 127 ) << ( 8 * c );

		}

		targetU32[ n32 + EXPONENTS_OFFSET ] = exponents;

		for ( let i = 0; i < 4; i ++ ) {

			const child = slots[ i ];
			let kind = NODE_KIND;
			let index = 0;
			let data = 0;
			if ( child !== - 1 ) {

				if ( ! IS_LEAF( child * UINT32_PER_NODE * 2, rootU16 ) ) {

					index = visit( child );

				} else if ( getLeaf ) {

					getLeaf( child, _child );
					( { kind, index, data } = _child );

				}

			}

			if ( getLeaf ) {

				// the low word holds the index and above it the low bits of the data
				const indexBits = kind === TLAS_LEAF_KIND ? 24 : 28;
				if ( index >= 2 ** indexBits || data >= 2 ** ( 46 - indexBits ) ) {

					throw new Error( 'packBVHBufferUtils: A triangle offset, triangle count, node or object index exceeds the limits of the BVH node.' );

				}

				const high = ( kind << 14 ) | ( data >>> ( 32 - indexBits ) );
				const h32 = n32 + CHILD_HIGH_OFFSET + ( i >> 1 );
				const highShift = 16 * ( i & 1 );
				targetU32[ n32 + CHILD_LOW_OFFSET + i ] = index | ( data << indexBits );
				targetU32[ h32 ] = ( targetU32[ h32 ] & ~ ( 0xffff << highShift ) ) | ( high << highShift );

			}

		}

		return index;

	}

}

// resolve an indirect buffer into a flat triangle index array
function dereferenceIndex( indexAttr, indirectBuffer ) {

	const indexArray = indexAttr ? indexAttr.array : null;
	const result = new Uint32Array( indirectBuffer.length * 3 );
	for ( let i = 0, l = indirectBuffer.length; i < l; i ++ ) {

		const i3 = 3 * i;
		const v3 = 3 * indirectBuffer[ i ];
		for ( let c = 0; c < 3; c ++ ) {

			result[ i3 + c ] = indexArray ? indexArray[ v3 + c ] : v3 + c;

		}

	}

	return result;

}

/**
 * Packs the TLAS into the shared node buffer, encoding each leaf as a TLAS leaf from its
 * `primitiveInfo` entry.
 *
 * @private
 * @param {Object} bvh
 * @param {Array|null} primitiveInfo - Per-primitive `{ objectIndex, nodeOffset }` used to encode TLAS
 * leaves. Pass null to write only the node bounds and leave the existing node data in place, as when
 * refreshing a refit tree whose topology is unchanged.
 * @param {number} nodeWriteOffset
 * @param {ArrayBuffer} target
 */
export function appendBVHData( bvh, primitiveInfo, nodeWriteOffset, target ) {

	const root = bvh._roots[ 0 ];
	const rootU32 = new Uint32Array( root );
	packNodes( root, 0, nodeWriteOffset, target, primitiveInfo && ( ( leaf, child ) => {

		// TLAS leaf - stores the cluster subtree's node index, which the GPU enters directly as the
		// BLAS entry node, and the object index.
		const { objectIndex, nodeOffset } = primitiveInfo[ rootU32[ leaf * UINT32_PER_NODE + 6 ] ];
		child.kind = TLAS_LEAF_KIND;
		child.index = nodeOffset;
		child.data = objectIndex;

	} ) );

}

/**
 * Returns the range of primitives under a BVH root, from its leaves.
 *
 * @private
 * @param {ArrayBuffer} root - A single BVH root's packed node buffer.
 * @returns {{offset:number,count:number}}
 */
export function getRootPrimitiveRange( root ) {

	const rootBuffer16 = new Uint16Array( root );
	const rootBuffer32 = new Uint32Array( root );
	let offset = Infinity;
	let count = 0;
	for ( let n32 = 0, l = rootBuffer32.length; n32 < l; n32 += UINT32_PER_NODE ) {

		if ( IS_LEAF( n32 * 2, rootBuffer16 ) ) {

			offset = Math.min( offset, rootBuffer32[ n32 + 6 ] );
			count += rootBuffer16[ n32 * 2 + 14 ];

		}

	}

	return { offset: count === 0 ? 0 : offset, count };

}

/**
 * Packs the subtree of a BVH root into the shared node buffer, rebasing leaf triangle offsets by
 * "geometryOffset".
 *
 * @private
 * @param {ArrayBuffer} root - The BVH root's packed node buffer.
 * @param {number} subtreeStart - Node index of the subtree root.
 * @param {number} geometryOffset - Triangle base added to leaf offsets.
 * @param {number} nodeWriteOffset - Node index in "target" to write the subtree root to.
 * @param {ArrayBuffer} target
 */
export function appendBVHSubtree( root, subtreeStart, geometryOffset, nodeWriteOffset, target ) {

	const rootU16 = new Uint16Array( root );
	const rootU32 = new Uint32Array( root );
	packNodes( root, subtreeStart, nodeWriteOffset, target, ( leaf, child ) => {

		// mesh leaf - rebase the triangle offset into the packed index buffer
		const l32 = leaf * UINT32_PER_NODE;
		child.kind = LEAF_KIND;
		child.index = rootU32[ l32 + 6 ] + geometryOffset;
		child.data = rootU16[ l32 * 2 + 14 ];

	} );

}

/**
 * Writes the triangle index data for a BVH's geometry into the shared index buffer, rebasing the
 * indices into the packed attribute buffer.
 *
 * @private
 * @param {Object} bvh
 * @param {{start:number,count:number,vertexStart:number}} range
 * @param {number} valueOffset
 * @param {number} writeOffset
 * @param {Uint32Array} target
 */
export function appendIndexData( bvh, range, valueOffset, writeOffset, target ) {

	const { geometry } = bvh;
	const { start, count, vertexStart } = range;
	if ( bvh.indirect ) {

		const dereferencedIndex = dereferenceIndex( geometry.index, bvh._indirectBuffer );
		for ( let i = 0; i < dereferencedIndex.length; i ++ ) {

			target[ i + writeOffset ] = dereferencedIndex[ i ] - vertexStart + valueOffset;

		}

	} else if ( geometry.index ) {

		for ( let i = 0; i < count; i ++ ) {

			target[ i + writeOffset ] = geometry.index.getX( i + start ) - vertexStart + valueOffset;

		}

	} else {

		for ( let i = 0; i < count; i ++ ) {

			target[ i + writeOffset ] = i + start + valueOffset;

		}

	}

}

/**
 * Expands the index data of a geometry in place into a record per triangle that holds its positions
 * beside its vertex indices, as three vec4: the edge from the first vertex to the second, the edge to
 * the third and the first vertex, each followed by the index of the first, second and third vertex.
 * The index data is "triangleCount * 3" words at "offset" of "target" and the records take four times that.
 *
 * @private
 * @param {number} triangleCount
 * @param {number} offset - Where the index data starts in "target", in 32-bit words.
 * @param {Float32Array} attributes - The packed vertex attributes the indices refer to.
 * @param {AttributeLayout} layout
 * @param {Uint32Array} target
 */
export function inlineTriangleData( triangleCount, offset, attributes, layout, target ) {

	const position = layout.members.find( member => member.name === 'position' ).offset;
	const { stride } = layout;
	const floats = new Float32Array( target.buffer, target.byteOffset, target.length );

	// back to front, so a record never overwrites the indices of a triangle still to expand
	for ( let i = triangleCount - 1; i >= 0; i -- ) {

		const i0 = target[ offset + i * 3 ];
		const i1 = target[ offset + i * 3 + 1 ];
		const i2 = target[ offset + i * 3 + 2 ];
		const a = i0 * stride + position;
		const b = i1 * stride + position;
		const c = i2 * stride + position;
		const record = offset + i * 12;
		for ( let j = 0; j < 3; j ++ ) {

			floats[ record + j ] = attributes[ b + j ] - attributes[ a + j ];
			floats[ record + 4 + j ] = attributes[ c + j ] - attributes[ a + j ];
			floats[ record + 8 + j ] = attributes[ a + j ];

		}

		target[ record + 3 ] = i0;
		target[ record + 7 ] = i1;
		target[ record + 11 ] = i2;

	}

}

/**
 * An attribute in the packed per-vertex layout.
 *
 * @typedef {Object} AttributeLayoutMember
 * @property {string} name - Geometry attribute name.
 * @property {string} type - Attribute type, eg "vec3f" or "oct16".
 * @property {string} structType - WGSL type of the unpacked value in the attribute struct.
 * @property {number} offset - Offset within the vertex in 32-bit words.
 * @property {number} size - Size in 32-bit words.
 */

/**
 * The tightly packed per-vertex attribute layout, as in `BVHComputeData.attributeLayout`.
 *
 * @typedef {Object} AttributeLayout
 * @property {Array<AttributeLayoutMember>} members - Attributes in declaration order.
 * @property {number} stride - Vertex stride in 32-bit words.
 */

// size in 32-bit words of each supported attribute type and the struct type it unpacks to. "oct16"
// octahedron-encodes a direction plus the sign of w into one word, "2x16float" and "4x16float" store
// two and four half floats.
const ATTRIBUTE_TYPES = {
	f32: { size: 1, structType: 'f32' },
	vec2f: { size: 2, structType: 'vec2f' },
	vec3f: { size: 3, structType: 'vec3f' },
	vec4f: { size: 4, structType: 'vec4f' },
	oct16: { size: 1, structType: 'vec4f' },
	'2x16float': { size: 1, structType: 'vec2f' },
	'4x16float': { size: 2, structType: 'vec4f' },
};

/**
 * Returns the tightly packed layout of the per-vertex attributes: each member's offset and size in
 * 32-bit words, in declaration order and without padding, and the vertex stride in words.
 *
 * @private
 * @param {Record<string,string>} attributes - Attribute name to attribute type map.
 * @returns {AttributeLayout}
 */
export function getAttributeLayout( attributes ) {

	const members = [];
	let stride = 0;
	for ( const name in attributes ) {

		const type = attributes[ name ];
		const info = ATTRIBUTE_TYPES[ type ];
		if ( ! info ) {

			throw new Error( `BVHComputeData: Unsupported attribute type "${ type }" for "${ name }".` );

		}

		const { size, structType } = info;
		members.push( { name, type, structType, offset: stride, size } );
		stride += size;

	}

	return { members, stride };

}

// adds the mesh's weighted morph target offsets for vertex "index" to "target", as three's "Mesh.getVertexPosition"
// does for positions
// NOTE: three.js has no function for reading the morphed value of attributes other than the position. Use one if it's
// added.
function applyMorphTargets( mesh, morphAttributes, index, target ) {

	const { morphTargetInfluences } = mesh;
	const { morphTargetsRelative } = mesh.geometry;
	_morphOffset.fill( 0 );
	for ( let i = 0, l = morphAttributes.length; i < l; i ++ ) {

		const influence = morphTargetInfluences[ i ];
		if ( influence === 0 ) {

			continue;

		}

		const morphAttribute = morphAttributes[ i ];
		for ( let c = 0, cl = morphAttribute.itemSize; c < cl; c ++ ) {

			// absolute morph targets store the morphed value rather than the offset
			const value = morphAttribute.getComponent( index, c );
			const morphOffset = morphTargetsRelative ? value : value - target.getComponent( c );
			_morphOffset[ c ] += influence * morphOffset;

		}

	}

	target.x += _morphOffset[ 0 ];
	target.y += _morphOffset[ 1 ];
	target.z += _morphOffset[ 2 ];
	target.w += _morphOffset[ 3 ];

}

/**
 * Writes a BVH's per-vertex attributes into the shared attribute buffer at the offsets given by the
 * layout, filling missing attributes with their defaults and applying bone transforms for skinned meshes.
 *
 * @private
 * @param {Object} bvh
 * @param {{vertexStart:number,vertexCount:number}} range
 * @param {number} writeOffset
 * @param {Float32Array} target
 * @param {AttributeLayout} layout - From `getAttributeLayout`.
 * @param {BVHComputeData} bvhData - Provides per-attribute defaults via `getDefaultAttributeValue`.
 */
export function appendGeometryData( bvh, range, writeOffset, target, layout, bvhData ) {

	// if "mesh" is present then it is assumed to be a SkinnedMeshBVH, whose positions are posed by the morph targets
	// and bones, normals and tangents by the bones, and every attribute by its morph targets
	const { geometry, mesh = null } = bvh;
	const { vertexStart, vertexCount } = range;
	const { members, stride } = layout;
	const words = new Uint32Array( target.buffer, target.byteOffset, target.length );
	members.forEach( ( { name, type, structType, offset, size } ) => {

		const attr = geometry.attributes[ name ];
		bvhData.getDefaultAttributeValue( name, _def );

		const isPosition = mesh && name === 'position';
		const isBoneTransformed = mesh && mesh.isSkinnedMesh && ( name === 'normal' || name === 'tangent' );
		const morphAttributes = mesh && mesh.morphTargetInfluences && ! isPosition ? geometry.morphAttributes[ name ] : null;
		const isPosed = isPosition || isBoneTransformed || Boolean( morphAttributes );

		// copy straight from the backing array since per-vertex accessors dominate update time on large
		// scenes. Normalized, half float, posed and packed values need the accessor path below to be converted.
		const isPacked = structType !== type;
		if ( attr && ! isPosed && ! isPacked && ! attr.normalized && ! attr.isFloat16BufferAttribute ) {

			const { itemSize } = attr;
			const array = attr.isInterleavedBufferAttribute ? attr.data.array : attr.array;
			const attrStride = attr.isInterleavedBufferAttribute ? attr.data.stride : itemSize;
			const attrOffset = attr.isInterleavedBufferAttribute ? attr.offset : 0;
			const copyCount = Math.min( itemSize, size );
			_def.toArray( _defArray );

			for ( let i = 0; i < vertexCount; i ++ ) {

				const readIndex = ( i + vertexStart ) * attrStride + attrOffset;
				const writeIndex = ( writeOffset + i ) * stride + offset;
				for ( let c = 0; c < size; c ++ ) {

					target[ writeIndex + c ] = c < copyCount ? array[ readIndex + c ] : _defArray[ c ];

				}

			}

			return;

		}

		for ( let i = 0; i < vertexCount; i ++ ) {

			if ( attr ) {

				_vec.fromBufferAttribute( attr, i + vertexStart );

				switch ( attr.itemSize ) {

					case 1:
						_vec.y = _def.y;
						_vec.z = _def.z;
						_vec.w = _def.w;
						break;
					case 2:
						_vec.z = _def.z;
						_vec.w = _def.w;
						break;
					case 3:
						_vec.w = _def.w;
						break;

				}

				if ( isPosition ) {

					// posed by the morph targets and bones, as the BVH bounds are
					mesh.getVertexPosition( i + vertexStart, _position );
					_vec.set( _position.x, _position.y, _position.z, _vec.w );

				} else {

					if ( morphAttributes ) {

						applyMorphTargets( mesh, morphAttributes, i + vertexStart, _vec );

					}

					if ( isBoneTransformed ) {

						mesh.applyBoneTransform( i + vertexStart, _vec );

					}

				}

			} else {

				_vec.copy( _def );

			}

			const writeIndex = ( writeOffset + i ) * stride + offset;
			if ( type === 'oct16' ) {

				words[ writeIndex ] = packOct16( _vec );

			} else if ( type === '2x16float' ) {

				words[ writeIndex ] = toHalfFloat( _vec.x ) | ( toHalfFloat( _vec.y ) << 16 );

			} else if ( type === '4x16float' ) {

				words[ writeIndex ] = toHalfFloat( _vec.x ) | ( toHalfFloat( _vec.y ) << 16 );
				words[ writeIndex + 1 ] = toHalfFloat( _vec.z ) | ( toHalfFloat( _vec.w ) << 16 );

			} else {

				for ( let c = 0; c < size; c ++ ) {

					target[ writeIndex + c ] = _vec.getComponent( c );

				}

			}

		}

	} );

}

// clamped first since DataUtils.toHalfFloat warns on every out of range value
function toHalfFloat( v ) {

	return DataUtils.toHalfFloat( Math.max( - 65504, Math.min( 65504, v ) ) );

}

/**
 * Octahedron-encodes the direction of a vector's xyz into one word: u as snorm16 in the low bits,
 * v as a 15-bit snorm above it, and the sign of w in the top bit. Unpacked in `getVertexFn`. Only
 * the direction and the sign of w are kept, so a zero vector unpacks to ( 0, 0, 1, 1 ).
 *
 * @private
 * @param {Vector4} v
 * @returns {number}
 */
export function packOct16( v ) {

	const { x, y, z, w } = v;
	const l1 = Math.abs( x ) + Math.abs( y ) + Math.abs( z );
	let u = l1 === 0 ? 0 : x / l1;
	let t = l1 === 0 ? 0 : y / l1;
	if ( z < 0 ) {

		// fold the lower hemisphere over the diagonals
		const pu = u;
		u = ( 1 - Math.abs( t ) ) * ( pu >= 0 ? 1 : - 1 );
		t = ( 1 - Math.abs( pu ) ) * ( t >= 0 ? 1 : - 1 );

	}

	const qu = Math.round( Math.max( - 1, Math.min( 1, u ) ) * 32767 );
	const qv = Math.round( Math.max( - 1, Math.min( 1, t ) ) * 16383 );
	return ( ( qu & 0xffff ) | ( ( qv & 0x7fff ) << 16 ) | ( w < 0 ? 0x80000000 : 0 ) ) >>> 0;

}

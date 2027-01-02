/** @import { StructTypeNode } from 'three/webgpu' */
/** @import { BVHComputeData } from '../BVHComputeData.js' */
import { DataUtils, Vector3, Vector4 } from 'three';
import { BYTES_PER_NODE, UINT32_PER_NODE, IS_LEAFNODE_FLAG } from '../../core/Constants.js';
import { IS_LEAF, LEFT_NODE, RIGHT_NODE } from '../../core/utils/nodeBufferUtils.js';

// the GPU node: both children's bounds as 16 bit steps from the frame of the tree being traversed
// ( six values each ), then the right child offset or triangle offset, then the split axis or leaf count.
// A TLAS leaf holds the frame of the BLAS subtree it enters in place of the bounds, as six floats.
export const GPU_BYTES_PER_NODE = 32;
export const GPU_UINT32_PER_NODE = GPU_BYTES_PER_NODE / 4;

// scratch
const _def = /* @__PURE__ */ new Vector4();
const _vec = /* @__PURE__ */ new Vector4();
const _position = /* @__PURE__ */ new Vector3();
const _defArray = [ 0, 0, 0, 0 ];
const _morphOffset = [ 0, 0, 0, 0 ];

// the largest quantized bounds value - child bounds are stored as 16 bit steps from a frame's origin
export const QUANTIZED_BOUNDS_MAX = 0xFFFF;

// scratch for stepping a float to the next representable value
const _stepF32 = /* @__PURE__ */ new Float32Array( 1 );
const _stepU32 = /* @__PURE__ */ new Uint32Array( _stepF32.buffer );

// the value reconstructed from a quantized coordinate with two 32 bit roundings ( multiply, then add )
function dequantize( origin, step, q ) {

	return Math.fround( origin + Math.fround( q * step ) );

}

// GPUs differ in whether "origin + q * step" is rounded once ( fused, e.g. NVIDIA ) or twice ( e.g. AMD on Metal ),
// so a decoded bound is only conservative if it is for both. With one rounding the result is the 32 bit float
// nearest the exact value, so it's enough to compare the exact value, which a TwoSum gives in 64 bit floats.
// https://en.wikipedia.org/wiki/2Sum
function compareExact( origin, step, q, v ) {

	const p = q * step;
	const s = origin + p;
	const pp = s - origin;
	const err = ( origin - ( s - pp ) ) + ( p - pp );
	return s !== v ? s - v : err;

}

function decodesAtMost( origin, step, q, v ) {

	return dequantize( origin, step, q ) <= v && compareExact( origin, step, q, v ) <= 0;

}

function decodesAtLeast( origin, step, q, v ) {

	return dequantize( origin, step, q ) >= v && compareExact( origin, step, q, v ) >= 0;

}

// writes the quantization frame for the bounds of source node "srcNode" into "target" at float offset
// "t32": the origin ( bounds min ) and then the size of one of the 65535 steps along each axis. The step
// is rounded up so the last step reaches the bounds max when decoded with 32 bit floats.
export function writeQuantizationFrame( rootF32, srcNode, targetF32, t32 ) {

	const r32 = srcNode * UINT32_PER_NODE;
	for ( let c = 0; c < 3; c ++ ) {

		const vMin = rootF32[ r32 + c ];
		const vMax = rootF32[ r32 + c + 3 ];

		// no finite step reaches an infinite bound, so the search below would never end
		if ( vMax > vMin && ! Number.isFinite( vMax - vMin ) ) {

			throw new Error( 'BVHComputeData: BVH bounds must be finite.' );

		}

		// an empty or flat frame only needs a nonzero step so the division is defined
		_stepF32[ 0 ] = vMax > vMin ? ( vMax - vMin ) / QUANTIZED_BOUNDS_MAX : 1;
		while ( vMax > vMin && ! decodesAtLeast( vMin, _stepF32[ 0 ], QUANTIZED_BOUNDS_MAX, vMax ) ) {

			_stepU32[ 0 ] ++;

		}

		targetF32[ t32 + c ] = vMin > vMax ? 0 : vMin;
		targetF32[ t32 + c + 3 ] = _stepF32[ 0 ];

	}

}

// writes the bounds of a source node into "target" at 16 bit offset "t16" as steps from the frame at
// float offset "f32" of "frameF32". The min is rounded down and the max up so the decoded box always
// contains the source box, and the bounds of an empty leaf become [ 65535, 0 ] so the GPU never enters it.
export function writeQuantizedBounds( rootF32, srcNode, frameF32, f32, targetU16, t16 ) {

	const r32 = srcNode * UINT32_PER_NODE;
	for ( let c = 0; c < 3; c ++ ) {

		const vMin = rootF32[ r32 + c ];
		const vMax = rootF32[ r32 + c + 3 ];
		if ( vMin > vMax ) {

			targetU16[ t16 + c ] = QUANTIZED_BOUNDS_MAX;
			targetU16[ t16 + c + 3 ] = 0;
			continue;

		}

		const origin = frameF32[ f32 + c ];
		const step = frameF32[ f32 + c + 3 ];
		let qMin = Math.min( Math.max( Math.floor( ( vMin - origin ) / step ), 0 ), QUANTIZED_BOUNDS_MAX );
		let qMax = Math.min( Math.max( Math.ceil( ( vMax - origin ) / step ), 0 ), QUANTIZED_BOUNDS_MAX );

		// the division and the decode round differently, so step outward until the decoded value is conservative
		while ( qMin > 0 && ! decodesAtMost( origin, step, qMin, vMin ) ) {

			qMin --;

		}

		while ( qMax < QUANTIZED_BOUNDS_MAX && ! decodesAtLeast( origin, step, qMax, vMax ) ) {

			qMax ++;

		}

		targetU16[ t16 + c ] = qMin;
		targetU16[ t16 + c + 3 ] = qMax;

	}

}

// decodes the bounds written by "writeQuantizedBounds" into "target" at float offset "t32" with two 32 bit
// roundings, as GPUs that don't fuse the multiply-add do
export function readQuantizedBounds( sourceU16, s16, frameF32, f32, targetF32, t32 ) {

	for ( let c = 0; c < 3; c ++ ) {

		const origin = frameF32[ f32 + c ];
		const step = frameF32[ f32 + c + 3 ];
		targetF32[ t32 + c ] = dequantize( origin, step, sourceU16[ s16 + c ] );
		targetF32[ t32 + c + 3 ] = dequantize( origin, step, sourceU16[ s16 + c + 3 ] );

	}

}

// writes both children's bounds of an internal source node into the GPU node at "n16", quantized against
// the frame at float offset "f32" of "frameF32"
function writeChildBounds( rootF32, rootU32, srcNode, frameF32, f32, targetU16, n16 ) {

	const r32 = srcNode * UINT32_PER_NODE;
	writeQuantizedBounds( rootF32, srcNode + 1, frameF32, f32, targetU16, n16 );
	writeQuantizedBounds( rootF32, srcNode + rootU32[ r32 + 6 ], frameF32, f32, targetU16, n16 + 6 );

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
 * Copies the packed nodes of the TLAS into the shared node buffer, encoding each leaf as a TLAS leaf
 * (`0xFF00` tag) from its `primitiveInfo` entry.
 *
 * @private
 * @param {Object} bvh
 * @param {Array|null} primitiveInfo - Per-primitive `{ objectIndex, nodeOffset }` used to encode TLAS
 * leaves. Pass null to write only the node bounds and leave the existing node data in place, as when
 * refreshing a refit tree whose topology is unchanged.
 * @param {number} nodeWriteOffset
 * @param {ArrayBuffer} target
 * @param {Float32Array} frameTarget - Receives the TLAS quantization frame ( origin, then step per axis )
 * the internal node bounds are written against.
 */
export function appendBVHData( bvh, primitiveInfo, nodeWriteOffset, target, frameTarget ) {

	const targetU16 = new Uint16Array( target );
	const targetU32 = new Uint32Array( target );
	const targetF32 = new Float32Array( target );

	bvh._roots.forEach( ( root, rootIndex ) => {

		const rootBuffer16 = new Uint16Array( root );
		const rootBuffer32 = new Uint32Array( root );
		const rootBufferF32 = new Float32Array( root );

		// GPU traversal only enters the first root
		const frameF32 = rootIndex === 0 ? frameTarget : new Float32Array( 6 );
		writeQuantizationFrame( rootBufferF32, 0, frameF32, 0 );

		for ( let i = 0, l = root.byteLength / BYTES_PER_NODE; i < l; i ++ ) {

			const r32 = i * UINT32_PER_NODE;
			const r16 = r32 * 2;
			const n32 = nodeWriteOffset * GPU_UINT32_PER_NODE;
			const isLeaf = IS_LEAF( r16, rootBuffer16 );

			// write the children's bounds - a leaf's bounds are held by its parent
			if ( ! isLeaf ) {

				writeChildBounds( rootBufferF32, rootBuffer32, i, frameF32, 0, targetU16, n32 * 2 );

			}

			// a refit only moves bounds, so the node data written on the first pass remains valid
			if ( primitiveInfo === null ) {

				nodeWriteOffset ++;
				continue;

			}

			if ( isLeaf ) {

				// TLAS leaf - stores the object index (low 24 bits, tagged with
				// 0xFF in the top byte) and the cluster subtree's absolute node offset, which the
				// GPU enters directly as the BLAS entry node.
				const offset = rootBuffer32[ r32 + 6 ];
				const count = rootBuffer16[ r16 + 14 ];

				// an empty bvh produces a single primitiveless leaf with no primitiveInfo entry; its
				// degenerate bounds keep the GPU from traversing into it, so write an empty placeholder.
				const info = count === 0 ? null : primitiveInfo[ offset ];
				const { objectIndex, nodeOffset } = info || { objectIndex: 0, nodeOffset: 0 };
				if ( objectIndex > 0x00ffffff ) {

					throw new Error( `packBVHBufferUtils: object index ${ objectIndex } exceeds the 24-bit TLAS leaf limit.` );

				}

				// the leaf's bounds fields hold the frame of the subtree it enters, which the BLAS nodes
				// are quantized against
				if ( info ) {

					const { subtree } = info;
					const subtreeRoot = new Float32Array( subtree.data.bvh._roots[ subtree.root ] );
					writeQuantizationFrame( subtreeRoot, subtree.node, targetF32, n32 );

				} else {

					targetF32.fill( 0, n32, n32 + 6 );

				}

				targetU32[ n32 + 6 ] = nodeOffset;
				targetU32[ n32 + 7 ] = 0xFF000000 | ( objectIndex & 0x00ffffff );

			} else {

				targetU32[ n32 + 6 ] = rootBuffer32[ r32 + 6 ];
				targetU32[ n32 + 7 ] = rootBuffer32[ r32 + 7 ];

			}

			nodeWriteOffset ++;

		}

	} );

}

/**
 * Counts the nodes in the contiguous (depth-first) subtree rooted at "nodeIndex". A subtree's node
 * count is `rightOffset + subtreeSize(rightChild)`, unwinding down the right spine.
 *
 * @private
 * @param {ArrayBuffer} root - A single BVH root's packed node buffer.
 * @param {number} nodeIndex - Node index (in node units) of the subtree root.
 * @returns {number}
 */
export function getSubtreeNodeCount( root, nodeIndex ) {

	return spanOf( new Uint16Array( root ), new Uint32Array( root ), nodeIndex );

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

// exact contiguous span ( node count ) of the subtree rooted at "nodeIndex"
function spanOf( rootBuffer16, rootBuffer32, nodeIndex ) {

	const isLeaf = IS_LEAF( nodeIndex * UINT32_PER_NODE * 2, rootBuffer16 );
	if ( isLeaf ) {

		return 1;

	}

	const rightOffset = rootBuffer32[ nodeIndex * UINT32_PER_NODE + 6 ];
	return rightOffset + spanOf( rootBuffer16, rootBuffer32, nodeIndex + rightOffset );

}

/**
 * Returns the number of nodes along the deepest root-to-leaf path of the subtree rooted at
 * node index "start". A lone leaf has a depth of 1.
 *
 * @private
 * @param {ArrayBuffer} root - A single BVH root's packed node buffer.
 * @param {number} start - Node index of the subtree root.
 * @returns {number}
 */
export function getMaxNodeDepth( root, start = 0 ) {

	const rootBuffer16 = new Uint16Array( root );
	const rootBuffer32 = new Uint32Array( root );
	let maxDepth = 0;

	traverse( start * UINT32_PER_NODE, 1 );
	return maxDepth;

	function traverse( node, depth ) {

		const n32 = node;
		const n16 = node * 2;
		const isLeaf = IS_LEAF( n16, rootBuffer16 );
		if ( isLeaf ) {

			maxDepth = Math.max( depth, maxDepth );

		} else {

			const right = RIGHT_NODE( n32, rootBuffer32 );
			const left = LEFT_NODE( n32 );
			traverse( left, depth + 1 );
			traverse( right, depth + 1 );

		}

	}

}

/**
 * Copies a single contiguous subtree (`[ subtreeStart, subtreeStart + subtreeSize )`) of a BVH root
 * into the shared node buffer, rebasing leaf triangle offsets by "geometryOffset". Internal nodes'
 * child offsets are relative and so remain valid on the contiguous copy.
 *
 * @private
 * @param {ArrayBuffer} root - The BVH root's packed node buffer.
 * @param {number} subtreeStart - Node index of the subtree root.
 * @param {number} subtreeSize - Number of nodes in the subtree.
 * @param {number} geometryOffset - Triangle base added to leaf offsets.
 * @param {number} nodeWriteOffset - Node index in "target" to write the subtree root to.
 * @param {ArrayBuffer} target
 */
export function appendBVHSubtree( root, subtreeStart, subtreeSize, geometryOffset, nodeWriteOffset, target ) {

	const targetU16 = new Uint16Array( target );
	const targetU32 = new Uint32Array( target );
	const rootBuffer16 = new Uint16Array( root );
	const rootBuffer32 = new Uint32Array( root );
	const rootBufferF32 = new Float32Array( root );

	// the subtree's nodes are quantized against its root's bounds, which the TLAS leaf entering it holds
	const frameF32 = new Float32Array( 6 );
	writeQuantizationFrame( rootBufferF32, subtreeStart, frameF32, 0 );

	for ( let k = 0; k < subtreeSize; k ++ ) {

		const src = subtreeStart + k;
		const r32 = src * UINT32_PER_NODE;
		const r16 = r32 * 2;
		const n32 = nodeWriteOffset * GPU_UINT32_PER_NODE;
		const n16 = n32 * 2;

		const isLeaf = IS_LEAF( r16, rootBuffer16 );
		if ( isLeaf ) {

			// mesh leaf ( 0xFFFF ) - rebase the triangle offset into the packed index buffer
			targetU32[ n32 + 6 ] = rootBuffer32[ r32 + 6 ] + geometryOffset;
			targetU16[ n16 + 14 ] = rootBuffer16[ r16 + 14 ];
			targetU16[ n16 + 15 ] = IS_LEAFNODE_FLAG;

		} else {

			// internal node - the children's bounds are stored here and the right-child offset is
			// relative, so it is valid as-is on the copy
			writeChildBounds( rootBufferF32, rootBuffer32, src, frameF32, 0, targetU16, n16 );
			targetU32[ n32 + 6 ] = rootBuffer32[ r32 + 6 ];
			targetU32[ n32 + 7 ] = rootBuffer32[ r32 + 7 ];

		}

		nodeWriteOffset ++;

	}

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

						// normals and tangents are directions, so the bones' translation must not apply. A tangent's
						// w is its handedness rather than a homogeneous coordinate, and is kept as is
						const w = _vec.w;
						_vec.w = 0;
						mesh.applyBoneTransform( i + vertexStart, _vec );
						_vec.w = w;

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

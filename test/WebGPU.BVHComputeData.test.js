import {
	BatchedMesh,
	Bone,
	Box3,
	BoxGeometry,
	BufferAttribute,
	BufferGeometry,
	Float16BufferAttribute,
	InstancedMesh,
	InterleavedBuffer,
	InterleavedBufferAttribute,
	Mesh,
	MeshBasicMaterial,
	REVISION,
	Skeleton,
	SkinnedMesh,
	TorusKnotGeometry,
	Vector3,
	Vector4,
} from 'three';
import { appendGeometryData, getAttributeLayout, getPackedSubtreeInfo, GPU_BYTES_PER_NODE } from '../src/webgpu/utils/packBVHBufferUtils.js';
import { CENTER, computeBatchedBoundsTree, MeshBVH, ObjectBVH } from '../src/index.js';
import { runTestMatrix } from './utils.js';

const attributes = {
	position: 'vec4f',
	normal: 'vec4f',
	uv: 'vec4f',
	tangent: 'vec4f',
	color: 'vec4f',
	interleaved: 'vec4f',
	half: 'vec4f',
	id: 'vec4f',
	missing: 'vec4f',
};
const names = Object.keys( attributes );

// BVHComputeData requires r185. Before that "three/webgpu" is either missing (0.159) or fails to load
// in node (0.168), so BVHComputeData is only imported when the tests run.
const IS_REVISION_185 = parseInt( REVISION ) >= 185;

let BVHComputeData;

function createGeometry() {

	const geometry = new TorusKnotGeometry( 1, 0.4, 40, 8 );
	const count = geometry.attributes.position.count;

	const tangent = new Float32Array( count * 4 ).map( ( v, i ) => Math.sin( i ) );
	geometry.setAttribute( 'tangent', new BufferAttribute( tangent, 4 ) );

	const color = new Uint8Array( count * 4 ).map( ( v, i ) => ( i * 37 ) % 256 );
	geometry.setAttribute( 'color', new BufferAttribute( color, 4, true ) );

	const interleaved = new InterleavedBuffer( new Float32Array( count * 5 ).map( ( v, i ) => i * 0.25 ), 5 );
	geometry.setAttribute( 'interleaved', new InterleavedBufferAttribute( interleaved, 3, 1 ) );

	const half = new Uint16Array( count * 2 ).map( ( v, i ) => 0x3c00 + i % 1024 );
	geometry.setAttribute( 'half', new Float16BufferAttribute( half, 2 ) );

	const id = new Uint16Array( count ).map( ( v, i ) => i );
	geometry.setAttribute( 'id', new BufferAttribute( id, 1 ) );

	return geometry;

}

// the attribute data follows the index data in the geometry buffer
function getPackedAttributes( data, indexCount ) {

	return new Float32Array( data.storage.geometry.value.array.buffer, indexCount * 4 );

}

// packs the range the way the accessor path does, as the reference for the copy path
function getExpected( data, geometry, vertexStart, vertexCount, mesh = null ) {

	const expected = new Float32Array( vertexCount * names.length * 4 );
	const def = new Vector4();
	const vec = new Vector4();
	for ( let i = 0; i < vertexCount; i ++ ) {

		names.forEach( ( name, m ) => {

			const attr = geometry.attributes[ name ];
			data.getDefaultAttributeValue( name, def );
			if ( attr ) {

				vec.fromBufferAttribute( attr, i + vertexStart );
				for ( let c = attr.itemSize; c < 4; c ++ ) {

					vec.setComponent( c, def.getComponent( c ) );

				}

				if ( mesh && ( name === 'position' || name === 'normal' || name === 'tangent' ) ) {

					mesh.applyBoneTransform( i + vertexStart, vec );

				}

			} else {

				vec.copy( def );

			}

			vec.toArray( expected, ( i * names.length + m ) * 4 );

		} );

	}

	return expected;

}

// Unpacks child "i" of a node as the GPU does. The node layout is described at "bvhNodeStruct".
function getPackedChild( buffer, node, i ) {

	const f32 = new Float32Array( buffer );
	const u32 = new Uint32Array( buffer );
	const n = node * GPU_BYTES_PER_NODE / 4;
	const box = new Box3();
	for ( let c = 0; c < 3; c ++ ) {

		const scale = 2 ** ( ( ( u32[ n + 3 ] >> ( 8 * c ) ) & 0xff ) - 127 );
		const qMin = ( u32[ n + 4 + c ] >> ( 8 * i ) ) & 0xff;
		const qMax = ( u32[ n + 7 + c ] >> ( 8 * i ) ) & 0xff;
		box.min.setComponent( c, Math.fround( f32[ n + c ] + qMin * scale ) );
		box.max.setComponent( c, Math.fround( f32[ n + c ] + qMax * scale ) );

	}

	const low = u32[ n + 10 + i ];
	const high = ( u32[ n + 14 + ( i >> 1 ) ] >> ( 16 * ( i & 1 ) ) ) & 0xffff;
	return { box, low, high, kind: high >> 14, isUsed: box.min.x <= box.max.x };

}

describe.skipIf( ! IS_REVISION_185 )( 'BVHComputeData', () => {

	beforeAll( async () => {

		( { BVHComputeData } = await import( '../src/webgpu/BVHComputeData.js' ) );

	} );

	it( 'packs every attribute layout the same as Vector4.fromBufferAttribute.', async () => {

		const geometry = createGeometry();
		const count = geometry.attributes.position.count;
		const data = new BVHComputeData( new Mesh( geometry ), { attributes } );
		await data.update();

		const packed = getPackedAttributes( data, geometry.index.count );
		expect( packed.slice( 0, count * names.length * 4 ) ).toEqual( getExpected( data, geometry, 0, count ) );

	} );

	it( 'packs a vertex range at a write offset, and skins positions, normals and tangents.', () => {

		const geometry = createGeometry();
		const count = geometry.attributes.position.count;
		geometry.setAttribute( 'skinIndex', new BufferAttribute( new Uint16Array( count * 4 ).map( ( v, i ) => i % 4 === 0 ? ( i >> 2 ) % 2 : 0 ), 4 ) );
		geometry.setAttribute( 'skinWeight', new BufferAttribute( new Float32Array( count * 4 ).map( ( v, i ) => i % 4 === 0 ? 1 : 0 ), 4 ) );

		const bones = [ new Bone(), new Bone() ];
		bones[ 0 ].add( bones[ 1 ] );
		const mesh = new SkinnedMesh( geometry );
		mesh.add( bones[ 0 ] );
		mesh.bind( new Skeleton( bones ) );
		bones[ 1 ].position.set( 1, 2, 3 );
		bones[ 1 ].rotation.set( 0.3, 0.5, 0.7 );
		mesh.updateMatrixWorld( true );
		mesh.skeleton.update();

		const data = new BVHComputeData( mesh, { attributes } );
		const layout = getAttributeLayout( attributes );
		const stride = layout.stride;
		const vertexStart = 17;
		const vertexCount = 50;
		const writeOffset = 9;
		const packed = new Float32Array( ( writeOffset + vertexCount ) * stride );

		appendGeometryData( { geometry, mesh }, { vertexStart, vertexCount }, writeOffset, packed, layout, data );

		expect( packed.slice( 0, writeOffset * stride ).every( v => v === 0 ) ).toBe( true );
		expect( packed.slice( writeOffset * stride ) ).toEqual( getExpected( data, geometry, vertexStart, vertexCount, mesh ) );

	} );

	it( 'lays out attributes in declaration order without padding.', () => {

		const layout = getAttributeLayout( {
			position: 'vec3f',
			normal: 'vec3f',
			tangent: 'vec4f',
			color: 'vec3f',
			uv: 'vec2f',
			uv1: 'vec2f',
			weight: 'f32',
		} );

		expect( layout.members.map( m => [ m.name, m.offset, m.size ] ) ).toEqual( [
			[ 'position', 0, 3 ],
			[ 'normal', 3, 3 ],
			[ 'tangent', 6, 4 ],
			[ 'color', 10, 3 ],
			[ 'uv', 13, 2 ],
			[ 'uv1', 15, 2 ],
			[ 'weight', 17, 1 ],
		] );
		expect( layout.stride ).toBe( 18 );
		expect( () => getAttributeLayout( { position: 'mat3x3f' } ) ).toThrow( 'Unsupported attribute type' );
		expect( () => getAttributeLayout( { id: 'u32' } ) ).toThrow( 'Unsupported attribute type' );

	} );

	it( 'reports the packed attribute layout after update.', async () => {

		const data = new BVHComputeData( new Mesh( createGeometry() ), { attributes: { position: 'vec3f', normal: 'oct16', uv: 'vec2f' } } );
		expect( data.attributeLayout ).toBe( null );

		await data.update();
		expect( data.attributeLayout.stride ).toBe( 6 );
		expect( data.attributeLayout.members.map( m => [ m.name, m.type, m.offset, m.size ] ) ).toEqual( [
			[ 'position', 'vec3f', 0, 3 ],
			[ 'normal', 'oct16', 3, 1 ],
			[ 'uv', 'vec2f', 4, 2 ],
		] );

	} );

	it( 'packs attributes smaller than vec4f at their own offsets.', async () => {

		const geometry = createGeometry();
		const uv1 = geometry.attributes.uv.clone();
		uv1.array.forEach( ( v, i, arr ) => arr[ i ] = v + 100 );
		geometry.setAttribute( 'uv1', uv1 );

		const count = geometry.attributes.position.count;
		// color ( normalized ) and half ( float16 ) take the accessor path
		const data = new BVHComputeData( new Mesh( geometry ), { attributes: { position: 'vec3f', uv: 'vec2f', uv1: 'vec2f', color: 'vec3f', half: 'vec2f' } } );
		await data.update();

		const packed = getPackedAttributes( data, geometry.index.count );
		const { position, uv, color, half } = geometry.attributes;
		for ( let i = 0; i < count; i ++ ) {

			const o = i * 12;
			expect( [ ...packed.slice( o, o + 12 ) ] ).toEqual( [
				position.getX( i ), position.getY( i ), position.getZ( i ),
				uv.getX( i ), uv.getY( i ),
				uv1.getX( i ), uv1.getY( i ),
				color.getX( i ), color.getY( i ), color.getZ( i ),
				half.getX( i ), half.getY( i ),
			].map( Math.fround ) );

		}

	} );

	it( 'packs "oct16" directions, "2x16float" uvs and "4x16float" colors.', async () => {

		// the path tracer layout from #961 with "2x16float" uvs comes to 36 bytes per vertex
		const layout = getAttributeLayout( { position: 'vec3f', normal: 'oct16', tangent: 'oct16', color: '4x16float', uv: '2x16float', uv1: '2x16float' } );
		expect( layout.members.map( m => [ m.name, m.offset, m.size, m.structType ] ) ).toEqual( [
			[ 'position', 0, 3, 'vec3f' ],
			[ 'normal', 3, 1, 'vec4f' ],
			[ 'tangent', 4, 1, 'vec4f' ],
			[ 'color', 5, 2, 'vec4f' ],
			[ 'uv', 7, 1, 'vec2f' ],
			[ 'uv1', 8, 1, 'vec2f' ],
		] );
		expect( layout.stride * 4 ).toBe( 36 );

		const geometry = new BufferGeometry();
		geometry.setAttribute( 'position', new BufferAttribute( new Float32Array( [ 0, 0, 0, 1, 0, 0, 0, 1, 0 ] ), 3 ) );
		geometry.setAttribute( 'normal', new BufferAttribute( new Float32Array( [ 0, 0, 1, 0, 0, - 1, 2, 0, 0 ] ), 3 ) );
		geometry.setAttribute( 'tangent', new BufferAttribute( new Float32Array( [ 1, 0, 0, - 1, 0, 1, 0, 1, 0, 0, - 1, - 1 ] ), 4 ) );
		geometry.setAttribute( 'color', new BufferAttribute( new Float32Array( [ 0.5, 1, 2, 1, 0, 0, 0, 0, 1e5, - 1, 0.25, 4 ] ), 4 ) );
		geometry.setAttribute( 'uv', new BufferAttribute( new Float32Array( [ 0.5, 1, 0, 0, 0.25, - 2 ] ), 2 ) );

		const data = new BVHComputeData( new Mesh( geometry ), { attributes: { position: 'vec3f', normal: 'oct16', tangent: 'oct16', color: '4x16float', uv: '2x16float' } } );
		const warn = vi.spyOn( console, 'warn' );
		try {

			await data.update();
			expect( warn ).not.toHaveBeenCalled();

		} finally {

			warn.mockRestore();

		}

		const words = data.storage.geometry.value.array.slice( 3, 3 + 3 * 8 );
		const vertex = i => [ ...words.slice( i * 8 + 3, i * 8 + 8 ) ];

		// u is snorm16 in the low bits, v a 15-bit snorm above it, the top bit is the sign of w
		expect( vertex( 0 ) ).toEqual( [ 0x00000000, 0x80007fff, 0x3c003800, 0x3c004000, 0x3c003800 ] );
		expect( vertex( 1 ) ).toEqual( [ 0x3fff7fff, 0x3fff0000, 0x00000000, 0x00000000, 0x00000000 ] );
		expect( vertex( 2 ) ).toEqual( [ 0x00007fff, 0xbfff7fff, 0xbc007bff, 0x44003400, 0xc0003400 ] );

		// a missing direction is written as word 0, which unpacks to ( 0, 0, 1, 1 )
		geometry.deleteAttribute( 'tangent' );
		const missingLayout = getAttributeLayout( { position: 'vec3f', tangent: 'oct16' } );
		const missing = new Uint32Array( 3 * missingLayout.stride ).fill( 0xffffffff );
		appendGeometryData( { geometry }, { vertexStart: 0, vertexCount: 3 }, 0, new Float32Array( missing.buffer ), missingLayout, data );
		expect( [ ...missing ].filter( ( w, i ) => i % 4 === 3 ) ).toEqual( [ 0, 0, 0 ] );

	} );

	it( 'packs the index data of every geometry before its attributes, relative to the geometry\'s vertices.', async () => {

		const indexed = new BoxGeometry();
		const nonIndexed = new BoxGeometry( 2, 2, 2 ).toNonIndexed();
		const data = new BVHComputeData( [ new Mesh( indexed ), new Mesh( nonIndexed ) ], { attributes: { position: 'vec3f' } } );
		await data.update();

		const indexCount = indexed.index.count + nonIndexed.attributes.position.count;
		const vertexCount = indexed.attributes.position.count + nonIndexed.attributes.position.count;
		const geometry = data.storage.geometry.value.array;
		expect( geometry.length ).toBe( indexCount + vertexCount * 3 );

		// every object record gives the start of its geometry's index and attributes, shared by the
		// records of one geometry's bvh roots
		const records = data.storage.objects.value.array;
		const recordLength = data.structs.objectRecord.getLength();
		const blocks = new Map();
		for ( let i = 0; i < records.length; i += recordLength ) {

			blocks.set( records[ i + 33 ], records[ i + 34 ] );

		}

		// one block per geometry, in either order
		expect( blocks.size ).toBe( 2 );
		expect( blocks.has( 0 ) ).toBe( true );

		// the bvh reorders each geometry's triangles, so compare each triangle's positions as a set
		const packed = new Float32Array( geometry.buffer );
		const toKey = ( x, y, z ) => [ x, y, z ].join();
		const packedTriangles = [];
		blocks.forEach( ( attributesOffset, indexOffset ) => {

			for ( let i = indexOffset; i < attributesOffset; i += 3 ) {

				const triangle = [ 0, 1, 2 ].map( k => {

					const vertexOffset = attributesOffset + geometry[ i + k ] * 3;
					return toKey( ...packed.slice( vertexOffset, vertexOffset + 3 ) );

				} );
				packedTriangles.push( triangle.join( '|' ) );

			}

		} );

		const expectedTriangles = [];
		[ indexed, nonIndexed ].forEach( geo => {

			const { position } = geo.attributes;
			const count = geo.index ? geo.index.count : position.count;
			for ( let i = 0; i < count; i += 3 ) {

				const triangle = [ 0, 1, 2 ].map( k => {

					const v = geo.index ? geo.index.getX( i + k ) : i + k;
					return toKey( ...[ position.getX( v ), position.getY( v ), position.getZ( v ) ].map( Math.fround ) );

				} );
				expectedTriangles.push( triangle.join( '|' ) );

			}

		} );

		expect( packedTriangles.sort() ).toEqual( expectedTriangles.sort() );

	} );

	it( 'packs a record of the positions and indices of every triangle with "inlineTriangles".', async () => {

		const indexed = new BoxGeometry();
		const nonIndexed = new BoxGeometry( 2, 2, 2 ).toNonIndexed();
		const options = { attributes: { position: 'vec3f' } };
		const reference = new BVHComputeData( [ new Mesh( indexed.clone() ), new Mesh( nonIndexed.clone() ) ], options );
		const data = new BVHComputeData( [ new Mesh( indexed ), new Mesh( nonIndexed ) ], { ...options, inlineTriangles: true } );
		await reference.update();
		await data.update();

		// the index data leaves the geometry buffer for three vec4 per triangle
		const indexCount = indexed.index.count + nonIndexed.attributes.position.count;
		const referenceGeometry = reference.storage.geometry.value.array;
		const geometry = new Float32Array( data.storage.geometry.value.array.buffer );
		const triangles = data.storage.triangles.value.array;
		const floats = new Float32Array( triangles.buffer );
		expect( geometry.length ).toBe( referenceGeometry.length - indexCount );
		expect( triangles.length ).toBe( indexCount * 4 );
		expect( reference.storage.triangles.value ).toBe( undefined );

		// the functions are built for one layout, so the option is fixed at construction
		expect( () => data.inlineTriangles = false ).toThrow();

		// every record holds the indices of the triangle it replaces and the edges and vertex they refer to
		const referenceInfo = reference.getAllObjectInfo();
		data.getAllObjectInfo().forEach( ( { indexOffset, attributesOffset, primitiveCount }, o ) => {

			expect( primitiveCount ).toBe( referenceInfo[ o ].primitiveCount );
			for ( let i = 0; i < primitiveCount; i ++ ) {

				const record = ( indexOffset + i * 3 ) * 4;
				const indices = [ triangles[ record + 3 ], triangles[ record + 7 ], triangles[ record + 11 ] ];
				const referenceIndex = referenceInfo[ o ].indexOffset + i * 3;
				expect( indices ).toEqual( [ ...referenceGeometry.slice( referenceIndex, referenceIndex + 3 ) ] );

				const [ a, b, c ] = indices.map( index => geometry.slice( attributesOffset + index * 3, attributesOffset + index * 3 + 3 ) );
				expect( [ ...floats.slice( record, record + 3 ) ] ).toEqual( [ ...b ].map( ( v, k ) => Math.fround( v - a[ k ] ) ) );
				expect( [ ...floats.slice( record + 4, record + 7 ) ] ).toEqual( [ ...c ].map( ( v, k ) => Math.fround( v - a[ k ] ) ) );
				expect( [ ...floats.slice( record + 8, record + 11 ) ] ).toEqual( [ ...a ] );

			}

		} );

	} );

	it( 'packs every triangle into one leaf of the four wide nodes, within the quantized bounds of its ancestors.', async () => {

		const geometry = new TorusKnotGeometry( 1, 0.4, 64, 16 );
		const data = new BVHComputeData( new Mesh( geometry ) );
		await data.update();

		const { buffer } = data.storage.nodes.value.array;
		const { index, attributes } = geometry;
		const covered = new Uint8Array( index.count / 3 );
		let contained = true;
		let nodeCount = 0;
		let childCount = 0;

		// returns the bounds of the triangles under the node
		const visit = ( node, isTLAS ) => {

			const nodeBox = new Box3();
			nodeCount ++;
			for ( let i = 0; i < 4; i ++ ) {

				const { box, low, high, kind, isUsed } = getPackedChild( buffer, node, i );
				if ( ! isUsed ) continue;

				const childBox = new Box3();
				if ( kind === 0 ) {

					childBox.copy( visit( low, isTLAS ) );

				} else if ( isTLAS ) {

					childBox.copy( visit( low & 0xffffff, false ) );

				} else {

					const offset = low & 0xfffffff;
					const count = ( low >>> 28 ) | ( ( high & 0x3fff ) << 4 );
					for ( let t = offset; t < offset + count; t ++ ) {

						covered[ t ] ++;
						for ( let v = 0; v < 3; v ++ ) {

							childBox.expandByPoint( new Vector3().fromBufferAttribute( attributes.position, index.getX( 3 * t + v ) ) );

						}

					}

				}

				contained = contained && box.containsBox( childBox );
				nodeBox.union( childBox );
				childCount ++;

			}

			return nodeBox;

		};

		visit( 0, true );
		expect( covered.every( c => c === 1 ) ).toBe( true );
		expect( contained ).toBe( true );
		expect( nodeCount ).toBe( buffer.byteLength / GPU_BYTES_PER_NODE );
		expect( childCount / nodeCount ).toBeGreaterThan( 3.3 );

	} );

	it( 'rewrites only the bounds of the top level nodes in updateTransforms, which still contain every object.', async () => {

		const geometry = new BoxGeometry();
		geometry.clearGroups();
		const meshes = new Array( 12 ).fill().map( ( v, i ) => {

			const mesh = new Mesh( geometry );
			mesh.position.set( i % 4, Math.floor( i / 4 ), 0 ).multiplyScalar( 3 );
			mesh.updateMatrixWorld( true );
			return mesh;

		} );
		const data = new BVHComputeData( meshes );
		await data.update();

		const nodes = data.storage.nodes.value.array;
		const before = nodes.slice();
		meshes.forEach( ( mesh, i ) => {

			mesh.position.set( Math.sin( i ), Math.cos( 2 * i ), i ).multiplyScalar( 5 );
			mesh.rotation.set( i, 2 * i, 3 * i );
			mesh.updateMatrixWorld( true );

		} );
		data.updateTransforms();

		// the children follow the origin, exponents and bounds of a node
		const wordsPerNode = GPU_BYTES_PER_NODE / 4;
		const isChildWord = ( v, i ) => i % wordsPerNode >= 10;
		expect( nodes.filter( isChildWord ) ).toEqual( before.filter( isChildWord ) );
		expect( nodes ).not.toEqual( before );

		const objectInfo = data.getAllObjectInfo();
		const found = new Set();
		let contained = true;
		const visit = node => {

			for ( let i = 0; i < 4; i ++ ) {

				const { box, low, high, kind, isUsed } = getPackedChild( nodes.buffer, node, i );
				if ( ! isUsed ) continue;

				if ( kind === 0 ) {

					visit( low );

				} else {

					// allow for the bounds of the object being computed in f32
					const objectIndex = ( low >>> 24 ) | ( ( high & 0x3fff ) << 8 );
					const objectBox = new Box3().setFromObject( objectInfo[ objectIndex ].object, true );
					contained = contained && box.expandByScalar( 1e-5 ).containsBox( objectBox );
					found.add( objectIndex );

				}

			}

		};

		visit( 0 );
		expect( contained ).toBe( true );
		expect( found.size ).toBe( meshes.length );

	} );

	it( 'throws from getShapecastFn for "boundsOrderFn" and without a bounds callback.', () => {

		const data = new BVHComputeData( new Mesh( new BoxGeometry() ) );
		const options = { shapeStruct: 'vec3f', intersectRangeFn: () => {} };
		expect( () => data.getShapecastFn( { ...options, intersectsBoundsFn: () => {}, boundsOrderFn: () => {} } ) ).toThrow( '"boundsOrderFn" has been replaced by "boundsDistanceFn"' );
		expect( () => data.getShapecastFn( options ) ).toThrow( 'requires "intersectsBoundsFn" or "boundsDistanceFn"' );

	} );

	it( 'throws when the BVH is deeper than the traversal stack.', async () => {

		// triangles spaced exponentially split off one at a time, giving a tree as deep as the count,
		// which packs into wide nodes a third as deep
		const count = 270;
		const positions = new Float32Array( count * 9 );
		for ( let i = 0; i < count; i ++ ) {

			const x = 2 ** ( i - 149 );
			positions.set( [ x, 0, 0, x, 1, 0, x, 0, 1 ], i * 9 );

		}

		const geometry = new BufferGeometry();
		geometry.setAttribute( 'position', new BufferAttribute( positions, 3 ) );
		geometry.boundsTree = new MeshBVH( geometry, { maxDepth: 300, targetLeafSize: 1 } );

		const data = new BVHComputeData( new Mesh( geometry ) );
		await expect( data.update() ).rejects.toThrow( 'BVH depth overruns the compute stack depth' );

	} );

	it( 'counts a stack entry for a node whose children are all leaves.', () => {

		// two triangles in separate leaves of one wide node, which a ray hitting both pushes
		const geometry = new BufferGeometry();
		geometry.setAttribute( 'position', new BufferAttribute( new Float32Array( [ 0, 0, 0, 1, 0, 0, 0, 1, 0, 5, 0, 0, 6, 0, 0, 5, 1, 0 ] ), 3 ) );
		const bvh = new MeshBVH( geometry, { targetLeafSize: 1 } );
		expect( getPackedSubtreeInfo( bvh._roots[ 0 ] ) ).toEqual( { nodeCount: 1, stackDepth: 1 } );

	} );

	it( 'packs a BVH whose bounds have an area beyond the f32 range.', () => {

		const bvh = new MeshBVH( new BoxGeometry( 3e19, 3e19, 3e19, 8, 8, 8 ) );
		expect( getPackedSubtreeInfo( bvh._roots[ 0 ] ).nodeCount ).toBeGreaterThan( 0 );

	} );

	it( 'accepts a MeshBVH and packs it without rebuilding it.', async () => {

		const geometry = createGeometry();
		const bvh = new MeshBVH( geometry );
		const data = new BVHComputeData( bvh );
		const getBVH = vi.spyOn( data, 'getBVH' );
		await data.update();

		expect( data.getAllObjectInfo()[ 0 ].primitiveCount ).toBe( geometry.index.count / 3 );
		getBVH.mock.results.forEach( result => expect( result.value ).toBe( bvh ) );

	} );

	it( 'throws for an unsupported object.', () => {

		const bvh = new ObjectBVH( new Mesh( new BoxGeometry() ) );
		expect( () => new BVHComputeData( bvh ) ).toThrow( 'BVHComputeData: Objects must be' );

	} );

	it( 'packs every instance of an InstancedMesh.', async () => {

		const geometry = createGeometry();
		const mesh = new InstancedMesh( geometry, new MeshBasicMaterial(), 3 );
		const data = new BVHComputeData( mesh );
		await data.update();

		const info = data.getAllObjectInfo();
		expect( info.map( ( { instanceId } ) => instanceId ).sort() ).toEqual( [ 0, 1, 2 ] );
		info.forEach( ( { primitiveCount } ) => expect( primitiveCount ).toBe( geometry.index.count / 3 ) );

	} );

	// without "boundsTrees" a bvh is generated for each geometry
	runTestMatrix( {
		strategy: [ CENTER ],
		boundsTrees: [ false, true ],
		deleted: [ false, true ],
	}, ( desc, { indirect, boundsTrees, deleted } ) => {

		it( `packs every active instance of a BatchedMesh with { ${ desc } }.`, async () => {

			const geometries = [ new BoxGeometry(), new TorusKnotGeometry( 1, 0.4, 40, 8 ) ];
			const vertexCount = geometries.reduce( ( sum, { attributes } ) => sum + attributes.position.count, 0 );
			const indexCount = geometries.reduce( ( sum, { index } ) => sum + index.count, 0 );
			const mesh = new BatchedMesh( 4, vertexCount, indexCount, new MeshBasicMaterial() );
			const ids = geometries.map( geometry => mesh.addGeometry( geometry ) );
			[ 0, 1, 0, 1 ].forEach( i => mesh.addInstance( ids[ i ] ) );

			if ( boundsTrees ) {

				computeBatchedBoundsTree.call( mesh, - 1, { indirect } );

			}

			if ( deleted ) {

				mesh.deleteInstance( 1 );

			}

			const data = new BVHComputeData( mesh, { attributes: { position: 'vec3f' } } );
			await data.update();
			data.updateTransforms();

			const info = data.getAllObjectInfo();
			expect( info.map( ( { instanceId } ) => instanceId ).sort() ).toEqual( deleted ? [ 0, 2, 3 ] : [ 0, 1, 2, 3 ] );
			info.forEach( ( { instanceId, primitiveCount } ) => {

				expect( primitiveCount ).toBe( geometries[ instanceId % 2 ].index.count / 3 );

			} );

		} );

	} );

	it( 'writes every field of the range in getBVH.', async () => {

		const box = new BoxGeometry();
		const batched = new BatchedMesh( 1, 2 * box.attributes.position.count, 2 * box.index.count, new MeshBasicMaterial() );
		batched.addGeometry( box );
		batched.addInstance( batched.addGeometry( box ) );

		const mesh = new Mesh( box );
		const data = new BVHComputeData( [ batched, mesh ], { attributes: { position: 'vec3f' } } );
		const { getBVH } = data;
		const ranges = [];
		data.getBVH = ( object, instanceId, range ) => {

			const bvh = getBVH.call( data, object, instanceId, range );
			if ( object === mesh ) {

				ranges.push( { ...range } );

			}

			return bvh;

		};

		await data.update();
		expect( ranges.length ).toBeGreaterThan( 0 );
		ranges.forEach( range => expect( range ).toMatchObject( { start: 0, count: 36, vertexStart: 0, vertexCount: 24 } ) );

	} );

	it( 'writes the buffers only for the latest of overlapping update calls.', async () => {

		// "update" disposes the previous buffers right before writing new ones
		const data = new BVHComputeData( new Mesh( new BoxGeometry() ), { attributes: { position: 'vec3f' } } );
		const dispose = vi.spyOn( data, 'dispose' );
		await Promise.all( [ data.update(), data.update() ] );
		expect( dispose ).toHaveBeenCalledTimes( 1 );

	} );

	it( 'does not write the buffers when disposed during an update.', async () => {

		const data = new BVHComputeData( new Mesh( new BoxGeometry() ), { attributes: { position: 'vec3f' } } );
		const promise = data.update();
		data.dispose();
		await promise;
		expect( data.getAllObjectInfo() ).toHaveLength( 0 );

		// and can be updated again afterward
		await data.update();
		expect( data.getAllObjectInfo().length ).toBeGreaterThan( 0 );

	} );

	it( 'returns where each object and geometry group was packed from getObjectInfo.', async () => {

		// a box has one group, and so one packed object, per side
		const grouped = new BoxGeometry();
		const single = new BoxGeometry( 2, 2, 2 );
		single.clearGroups();

		const groupedMesh = new Mesh( grouped );
		const singleMesh = new Mesh( single );
		const data = new BVHComputeData( [ groupedMesh, singleMesh ], { attributes: { position: 'vec3f' } } );
		expect( data.getObjectInfo( groupedMesh ) ).toBe( null );
		await data.update();

		const geometry = data.storage.geometry.value.array;
		const packed = new Float32Array( geometry.buffer );
		const toKey = ( x, y, z ) => [ x, y, z ].join();

		// the positions of every triangle of an object, read the way a shader does
		const readTriangles = info => {

			const triangles = [];
			for ( let t = info.primitiveOffset, l = info.primitiveOffset + info.primitiveCount; t < l; t ++ ) {

				const triangle = [ 0, 1, 2 ].map( k => {

					const vertexOffset = info.attributesOffset + geometry[ info.indexOffset + t * 3 + k ] * 3;
					return toKey( ...packed.slice( vertexOffset, vertexOffset + 3 ) );

				} );
				triangles.push( triangle.join( '|' ) );

			}

			return triangles.sort();

		};

		// the positions of a range of a geometry's triangles
		const expectedTriangles = ( geo, start, count ) => {

			const { position } = geo.attributes;
			const triangles = [];
			for ( let i = start; i < start + count; i += 3 ) {

				const triangle = [ 0, 1, 2 ].map( k => {

					const v = geo.index.getX( i + k );
					return toKey( ...[ position.getX( v ), position.getY( v ), position.getZ( v ) ].map( Math.fround ) );

				} );
				triangles.push( triangle.join( '|' ) );

			}

			return triangles.sort();

		};

		// the source index is read before it is compared since the bvh reorders it within each group
		const objectIndices = new Set();
		grouped.groups.forEach( ( group, g ) => {

			const info = data.getObjectInfo( groupedMesh, 0, g );
			objectIndices.add( info.objectIndex );
			expect( info.primitiveCount ).toBe( group.count / 3 );
			expect( readTriangles( info ) ).toEqual( expectedTriangles( grouped, group.start, group.count ) );

		} );

		const singleInfo = data.getObjectInfo( singleMesh );
		objectIndices.add( singleInfo.objectIndex );
		expect( singleInfo.primitiveOffset ).toBe( 0 );
		expect( singleInfo.primitiveCount ).toBe( single.index.count / 3 );
		expect( readTriangles( singleInfo ) ).toEqual( expectedTriangles( single, 0, single.index.count ) );

		// every group is its own object, and all of a geometry's groups share its block
		expect( objectIndices.size ).toBe( grouped.groups.length + 1 );
		expect( data.getObjectInfo( groupedMesh, 0, 1 ).indexOffset ).toBe( data.getObjectInfo( groupedMesh ).indexOffset );
		expect( singleInfo.indexOffset ).not.toBe( data.getObjectInfo( groupedMesh ).indexOffset );

		expect( data.getObjectInfo( new Mesh( grouped ) ) ).toBe( null );
		expect( data.getObjectInfo( groupedMesh, 0, grouped.groups.length ) ).toBe( null );

		// every object's info, in object index order
		const allInfo = data.getAllObjectInfo();
		expect( allInfo ).toHaveLength( grouped.groups.length + 1 );
		allInfo.forEach( ( info, i ) => {

			expect( info.objectIndex ).toBe( i );
			expect( data.getObjectInfo( info.object, info.instanceId, info.group ) ).toEqual( info );

		} );

	} );

} );

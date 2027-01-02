import {
	BatchedMesh,
	Bone,
	Box3,
	BoxGeometry,
	BufferAttribute,
	BufferGeometry,
	Float16BufferAttribute,
	Group,
	InstancedMesh,
	InterleavedBuffer,
	InterleavedBufferAttribute,
	Matrix4,
	Mesh,
	MeshBasicMaterial,
	REVISION,
	Skeleton,
	SkinnedMesh,
	TorusKnotGeometry,
	Vector3,
	Vector4,
} from 'three';
import { appendGeometryData, getAttributeLayout } from '../src/webgpu/utils/packBVHBufferUtils.js';
import { CENTER, computeBatchedBoundsTree, MeshBVH, ObjectBVH } from '../src/index.js';
import { ClusteredBVH } from '../src/webgpu/ClusteredBVH.js';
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

				if ( mesh && name === 'position' ) {

					mesh.applyBoneTransform( i + vertexStart, vec );

				} else if ( mesh && ( name === 'normal' || name === 'tangent' ) ) {

					// directions are transformed without the bones' translation and keep their w
					const w = vec.w;
					vec.w = 0;
					mesh.applyBoneTransform( i + vertexStart, vec );
					vec.w = w;

				}

			} else {

				vec.copy( def );

			}

			vec.toArray( expected, ( i * names.length + m ) * 4 );

		} );

	}

	return expected;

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

	it( 'skins normals and tangents as directions, without the translation of the bones.', () => {

		// every vertex follows one bone, which is rotated and moved away from its bind pose
		const geometry = new BoxGeometry();
		geometry.computeTangents();

		const { position, normal, tangent } = geometry.attributes;
		const count = position.count;
		for ( let i = 0; i < count; i ++ ) {

			tangent.setW( i, i % 2 === 0 ? 1 : - 1 );

		}

		geometry.setAttribute( 'skinIndex', new BufferAttribute( new Uint16Array( count * 4 ), 4 ) );
		geometry.setAttribute( 'skinWeight', new BufferAttribute( new Float32Array( count * 4 ).map( ( v, i ) => i % 4 === 0 ? 1 : 0 ), 4 ) );

		const bone = new Bone();
		const mesh = new SkinnedMesh( geometry );
		mesh.add( bone );
		mesh.bind( new Skeleton( [ bone ] ) );
		bone.position.set( 1, 2, 3 );
		bone.rotation.set( 0.3, 0.5, 0.7 );
		mesh.updateMatrixWorld( true );
		mesh.skeleton.update();

		const skinnedAttributes = { position: 'vec3f', normal: 'vec3f', tangent: 'vec4f' };
		const data = new BVHComputeData( mesh, { attributes: skinnedAttributes } );
		const layout = getAttributeLayout( skinnedAttributes );
		const packed = new Float32Array( count * layout.stride );
		appendGeometryData( { geometry, mesh }, { vertexStart: 0, vertexCount: count }, 0, packed, layout, data );

		// the bone moves the positions, and only rotates the normals and tangents, as three.js' skinning shader does.
		// The handedness in the tangent's w is unchanged
		const expected = new Float32Array( count * layout.stride );
		const vec = new Vector3();
		for ( let i = 0; i < count; i ++ ) {

			vec.fromBufferAttribute( position, i ).applyQuaternion( bone.quaternion ).add( bone.position ).toArray( expected, i * layout.stride );
			vec.fromBufferAttribute( normal, i ).applyQuaternion( bone.quaternion ).toArray( expected, i * layout.stride + 3 );
			vec.fromBufferAttribute( tangent, i ).applyQuaternion( bone.quaternion ).toArray( expected, i * layout.stride + 6 );
			expected[ i * layout.stride + 9 ] = tangent.getW( i );

		}

		packed.forEach( ( value, i ) => expect( value ).toBeCloseTo( expected[ i ], 5 ) );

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

	it( 'throws when the BVH is deeper than the traversal stack.', async () => {

		// triangles spaced exponentially split off one at a time, giving a tree as deep as the count
		const count = 80;
		const positions = new Float32Array( count * 9 );
		for ( let i = 0; i < count; i ++ ) {

			const x = 2 ** i;
			positions.set( [ x, 0, 0, x, 1, 0, x, 0, 1 ], i * 9 );

		}

		const geometry = new BufferGeometry();
		geometry.setAttribute( 'position', new BufferAttribute( positions, 3 ) );
		geometry.boundsTree = new MeshBVH( geometry, { maxDepth: 100, targetLeafSize: 1 } );

		const data = new BVHComputeData( new Mesh( geometry ) );
		await expect( data.update() ).rejects.toThrow( 'BVH depth overruns the compute stack depth' );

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

	describe( 'adjustPrimitiveBounds', () => {

		// a scene with enough triangles per mesh to be split into several clusters, a moved mesh and an InstancedMesh
		function createScene() {

			const geometry = new TorusKnotGeometry( 1, 0.4, 100, 16 );
			const movedMesh = new Mesh( geometry );
			movedMesh.position.set( 3, - 2, 1 );
			movedMesh.rotation.set( 0.3, 1.2, - 0.5 );
			movedMesh.scale.setScalar( 1.5 );

			const instancedMesh = new InstancedMesh( geometry, new MeshBasicMaterial(), 2 );
			instancedMesh.position.set( - 4, 0, 0 );
			instancedMesh.setMatrixAt( 0, new Matrix4().makeTranslation( 0, 5, 0 ) );
			instancedMesh.setMatrixAt( 1, new Matrix4().makeRotationY( 0.7 ).scale( new Vector3( 2, 1, 0.5 ) ) );

			const objects = [ new Mesh( geometry ), movedMesh, instancedMesh ];
			objects.forEach( object => object.updateMatrixWorld() );

			return { objects, movedMesh, instancedMesh };

		}

		// the bounds "ClusteredBVH" writes for every top level primitive
		function getPrimitiveBounds( clusteredBVH ) {

			const count = clusteredBVH.primitiveBuffer.length / clusteredBVH.primitiveBufferStride;
			const bounds = new Float32Array( count * 6 );
			for ( let i = 0; i < count; i ++ ) {

				clusteredBVH.writePrimitiveBounds( i, bounds, i * 6 );

			}

			return bounds;

		}

		function getBox( bounds, i ) {

			return new Box3().setFromArray( bounds.subarray( i * 6, i * 6 + 6 ) );

		}

		// identifies a primitive across builds, which may order the primitives differently
		function getPrimitiveKey( clusteredBVH, i ) {

			const { primitiveBuffer, primitiveBufferStride } = clusteredBVH;
			return primitiveBuffer.subarray( i * primitiveBufferStride, ( i + 1 ) * primitiveBufferStride ).join();

		}

		it( 'writes the same bounds and nodes without a callback.', async () => {

			const { objects } = createScene();
			const reference = new BVHComputeData( objects, { attributes: { position: 'vec3f' } } );
			await reference.update();

			// a callback that leaves the target as is must not change anything, either
			for ( const adjustPrimitiveBounds of [ null, () => {} ] ) {

				const data = new BVHComputeData( objects, { attributes: { position: 'vec3f' }, adjustPrimitiveBounds } );
				await data.update();

				expect( getPrimitiveBounds( data.bvh ) ).toEqual( getPrimitiveBounds( reference.bvh ) );
				expect( new Uint8Array( data.bvh._roots[ 0 ] ) ).toEqual( new Uint8Array( reference.bvh._roots[ 0 ] ) );
				expect( new Uint8Array( data.storage.nodes.value.array.buffer ) ).toEqual( new Uint8Array( reference.storage.nodes.value.array.buffer ) );

			}

		} );

		it( 'widens the bounds of the objects the callback adjusts.', async () => {

			const { objects, movedMesh } = createScene();
			const reference = new BVHComputeData( objects, { attributes: { position: 'vec3f' } } );
			await reference.update();

			const data = new BVHComputeData( objects, {
				attributes: { position: 'vec3f' },
				adjustPrimitiveBounds: ( object, instanceId, localBox, inverseMatrixWorld, target ) => {

					if ( object === movedMesh ) {

						target.expandByScalar( 1 );

					}

				},
			} );
			await data.update();

			const { bvh } = data;
			const referenceBounds = getPrimitiveBounds( reference.bvh );
			const adjustedBounds = getPrimitiveBounds( bvh );
			const referenceIndices = new Map();
			for ( let i = 0, l = referenceBounds.length / 6; i < l; i ++ ) {

				referenceIndices.set( getPrimitiveKey( reference.bvh, i ), i );

			}

			let adjustedCount = 0;
			for ( let i = 0, l = adjustedBounds.length / 6; i < l; i ++ ) {

				const object = bvh.objects[ bvh.getObjectId( bvh.primitiveBuffer[ 2 * i ] ) ];
				const key = getPrimitiveKey( bvh, i );
				expect( referenceIndices.has( key ) ).toBe( true );

				const referenceBox = getBox( referenceBounds, referenceIndices.get( key ) );
				const adjustedBox = getBox( adjustedBounds, i );
				const expectedBox = referenceBox.clone();
				if ( object === movedMesh ) {

					adjustedCount ++;
					expectedBox.expandByScalar( 1 );

				}

				// the box is widened before it is rounded to 32 bit floats, so it is compared with a tolerance
				expect( adjustedBox.containsBox( referenceBox ) ).toBe( true );
				expect( adjustedBox.min.distanceTo( expectedBox.min ) ).toBeLessThan( 1e-5 );
				expect( adjustedBox.max.distanceTo( expectedBox.max ) ).toBeLessThan( 1e-5 );

			}

			// the moved mesh is split into several clusters, and the top level bounds hold the widened ones
			expect( adjustedCount ).toBeGreaterThan( 1 );
			const rootBox = new Box3().setFromArray( new Float32Array( bvh._roots[ 0 ], 0, 6 ) );
			const referenceRootBox = new Box3().setFromArray( new Float32Array( reference.bvh._roots[ 0 ], 0, 6 ) );
			expect( rootBox.containsBox( referenceRootBox ) ).toBe( true );
			expect( rootBox.equals( referenceRootBox ) ).toBe( false );

		} );

		it( 'passes the object, instance, local bounds and inverse matrix with the target in the bvh frame.', () => {

			const { objects, movedMesh, instancedMesh } = createScene();
			const root = new Group();
			root.position.set( 1, 2, 3 );
			root.rotation.set( 0, 0.4, 0 );
			root.add( ...objects );
			root.updateMatrixWorld();

			// "getBVH" must return the same bvh for the same geometry
			const bvhCache = new Map();
			const getBVH = object => {

				if ( ! bvhCache.has( object.geometry ) ) {

					bvhCache.set( object.geometry, new MeshBVH( object.geometry ) );

				}

				return bvhCache.get( object.geometry );

			};

			const calls = [];
			const clusteredBVH = new ClusteredBVH( root, {
				getBVH,
				adjustPrimitiveBounds: ( object, instanceId, localBox, inverseMatrixWorld, target ) => {

					calls.push( {
						object,
						instanceId,
						localBox: localBox.clone(),
						inverseMatrixWorld: inverseMatrixWorld.clone(),
						target: target.clone(),
					} );

				},
			} );

			// the callback runs once for every primitive written
			calls.length = 0;
			getPrimitiveBounds( clusteredBVH );
			expect( calls ).toHaveLength( clusteredBVH.primitiveBuffer.length / clusteredBVH.primitiveBufferStride );

			const instanceMatrix = new Matrix4();
			const expectedMatrix = new Matrix4();
			const inverseRootMatrix = root.matrixWorld.clone().invert();
			calls.forEach( ( { object, instanceId, localBox, inverseMatrixWorld, target }, i ) => {

				const compositeId = clusteredBVH.primitiveBuffer[ 2 * i ];
				expect( object ).toBe( clusteredBVH.objects[ clusteredBVH.getObjectId( compositeId ) ] );
				expect( instanceId ).toBe( clusteredBVH.getInstanceId( compositeId ) );
				expect( inverseMatrixWorld.equals( inverseRootMatrix ) ).toBe( true );

				// "localBox" is in the object's local space, "target" holds it mapped into the bvh frame
				expectedMatrix.copy( object.matrixWorld );
				if ( object.isInstancedMesh ) {

					object.getMatrixAt( instanceId, instanceMatrix );
					expectedMatrix.multiply( instanceMatrix );

				}

				expectedMatrix.premultiply( inverseMatrixWorld );
				const expectedBox = localBox.clone().applyMatrix4( expectedMatrix );
				expect( target.min.distanceTo( expectedBox.min ) ).toBeLessThan( 1e-5 );
				expect( target.max.distanceTo( expectedBox.max ) ).toBeLessThan( 1e-5 );

			} );

			expect( calls.some( ( { object } ) => object === movedMesh ) ).toBe( true );
			expect( calls.filter( ( { object } ) => object === instancedMesh ).map( ( { instanceId } ) => instanceId ).sort() ).toEqual( [ 0, 1 ] );

		} );

	} );

} );

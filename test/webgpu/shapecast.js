import { BoxGeometry, BufferAttribute, BufferGeometry, DataUtils, DoubleSide, Group, Matrix3, Matrix4, Mesh, OrthographicCamera, PerspectiveCamera, Ray, TorusKnotGeometry, Triangle, Vector3 } from 'three';
import { WebGPURenderer, StorageBufferAttribute, StructTypeNode } from 'three/webgpu';
import { storage, uint, uniform } from 'three/tsl';
import { MeshBVH, NOT_INTERSECTED, INTERSECTED, STOP_TRAVERSAL } from '../../src/index.js';
import { BVHComputeData, closestPointToTriangle, ndcToCameraRay, intersectRayTriangle, wgslTagFn, rayStruct, rayIntersectionResultStruct, pointQueryResultStruct, bvhNodeBoundsStruct, bvhNodeStruct } from '../../src/webgpu/index.js';
import { rayNodeDistance, toTraversalRay, traversalRayStruct, FLT_MAX } from '../../src/webgpu/shapecastFns/rayShapecastUtils.js';

async function init() {

	const geometry = new BoxGeometry();
	geometry.clearGroups();
	geometry.boundsTree = new MeshBVH( geometry, { targetLeafSize: 1 } );
	const meshes = [ new Mesh( geometry ), new Mesh( geometry ) ];
	meshes[ 0 ].scale.set( 2, 3, 4 );
	meshes[ 1 ].position.z = - 5;
	meshes.forEach( mesh => mesh.updateMatrixWorld( true ) );
	const data = new BVHComputeData( meshes );
	await data.update();

	const adapter = await navigator.gpu?.requestAdapter();
	if ( ! adapter ) throw new Error( 'A hardware WebGPU adapter is required.' );
	window.adapterInfo = { vendor: adapter.info.vendor, architecture: adapter.info.architecture, device: adapter.info.device, description: adapter.info.description };
	if ( adapter.info.isFallbackAdapter || /swiftshader|llvmpipe|lavapipe|software/i.test( JSON.stringify( window.adapterInfo ) ) ) {

		throw new Error( 'Software WebGPU adapters are not supported by these tests.' );

	}

	// Use the verified adapter's device so the renderer cannot select a fallback adapter.
	const device = await adapter.requestDevice();
	const renderer = new WebGPURenderer( { device } );
	await renderer.init();

	async function readCompute( fn, count ) {

		const attribute = new StorageBufferAttribute( count, 1, Uint32Array );
		const output = storage( attribute, 'uint', count );
		const kernel = fn( output ).compute( 1 );
		renderer.backend.device.pushErrorScope( 'validation' );
		await renderer.computeAsync( kernel );
		const result = Array.from( new Uint32Array( await renderer.getArrayBufferAsync( attribute ) ) );
		const error = await renderer.backend.device.popErrorScope();
		if ( error ) throw new Error( error.message );
		return result;

	}

	// Exercise multiple BLAS leaves and TLAS placements, with hooks that detect leaked state.
	window.testShapecast = async ( booleanResult, hit, stopAfter, skipObject = - 1 ) => {

		const resetCount = uint( 0 ).toVar();
		const activeObject = uint( 0 ).toVar();
		const resultStruct = new StructTypeNode( { visits: 'uint', transforms: 'uint', badState: 'uint' }, 'TestResult' );
		const query = data.getShapecastFn( {
			shapeStruct: rayStruct,
			resultStruct,
			prefixFn: wgslTagFn`
				fn prefix() -> void {
					${ resetCount } = 0u;
					${ activeObject } = 0u;
				}
			`,
			intersectsBoundsFn: wgslTagFn`
				fn bounds( ray: ${ rayStruct }, bounds: ${ bvhNodeBoundsStruct }, result: ptr<function, ${ resultStruct }> ) -> u32 { return 1u; }
			`,
			intersectRangeFn: wgslTagFn`
				fn range( ray: ${ rayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ resultStruct }> ) -> ${ booleanResult ? 'bool' : 'u32' } {
					result.visits += 1u;
					if ( ${ activeObject } == 0u ) { result.badState += 1u; }
					${ booleanResult ? `return ${ hit ? 'true' : 'false' };` : '' }
					${ booleanResult ? '' : `if ( result.visits == ${ stopAfter }u ) { return ${ STOP_TRAVERSAL }u; }` }
					${ booleanResult ? '' : `return ${ hit ? 1 : 0 }u;` }
				}
			`,
			transformShapeFn: wgslTagFn`
				fn testTransformShape( ray: ptr<function, ${ rayStruct }>, objectIndex: u32 ) -> bool {
					${ skipObject === - 1 ? '' : `if ( objectIndex == ${ skipObject }u ) { return false; }` }
					${ activeObject } = objectIndex + 1u;
					return true;
				}
			`,
			transformResultFn: wgslTagFn`
				fn finish( result: ptr<function, ${ resultStruct }>, objectIndex: u32 ) -> void {
					result.transforms += 1u;
					if ( ${ activeObject } != objectIndex + 1u ) { result.badState += 1u; }
				}
			`,
			resetShapeFn: wgslTagFn`
				fn reset( objectIndex: u32 ) -> void { ${ resetCount } += 1u; ${ activeObject } = 0u; }
			`,
		} );
		return readCompute( output => wgslTagFn`
			fn run() -> void {
				var ray: ${ rayStruct };
				var result: ${ resultStruct };
				let hit = ${ query }( ray, &result );
				${ output }[ 0 ] = u32( hit );
				${ output }[ 1 ] = result.visits;
				${ output }[ 2 ] = result.transforms;
				${ output }[ 3 ] = ${ resetCount };
				${ output }[ 4 ] = result.badState + ${ activeObject };
			}
		`(), 5 );

	};

	window.testRays = async () => readCompute( output => wgslTagFn`
		fn rays() -> void {
			var ray: ${ rayStruct };
			ray.origin = vec3f( 0.1, 0.1, 5.0 );
			ray.direction = vec3f( 0.0, 0.0, -1.0 );
			var first: ${ rayIntersectionResultStruct };
			${ output }[ 0 ] = u32( ${ data.fns.raycastAnyHit }( ray ) );
			${ output }[ 1 ] = u32( ${ data.fns.raycastFirstHit }( ray, &first ) );
			${ output }[ 2 ] = u32( first.dist * 100.0 );
			ray.maxDist = 3.0;
			${ output }[ 3 ] = u32( ${ data.fns.raycastAnyHit }( ray ) );
			var bounded: ${ rayIntersectionResultStruct };
			${ output }[ 4 ] = u32( ${ data.fns.raycastFirstHit }( ray, &bounded ) );
			ray.maxDist = 3.1;
			${ output }[ 5 ] = u32( ${ data.fns.raycastAnyHit }( ray ) );
			ray.origin.x = 10.0;
			${ output }[ 6 ] = u32( ${ data.fns.raycastAnyHit }( ray ) );
			${ output }[ 7 ] = ${ NOT_INTERSECTED }u;
			${ output }[ 8 ] = ${ INTERSECTED }u;
			${ output }[ 9 ] = ${ STOP_TRAVERSAL }u;
		}
	`(), 10 );

	// Rays down -z onto a 4000 unit wide box, with an x direction small enough that the quantized
	// step of a wide node divided by it overflows. Returns the hit distance of each ray, times 100.
	window.testTinyDirectionRays = async () => {

		const geometry = new BoxGeometry( 4000, 4000, 1 );
		geometry.boundsTree = new MeshBVH( geometry, { targetLeafSize: 1 } );
		const bigData = new BVHComputeData( new Mesh( geometry ) );
		await bigData.update();
		const result = await readCompute( output => wgslTagFn`
			fn tinyDirectionRays() -> void {
				let dx = array<f32, 5>( 0.0, 2e-38, - 2e-38, 1e-30, 1e-6 );
				for ( var i = 0u; i < 5u; i ++ ) {
					var ray: ${ rayStruct };
					ray.origin = vec3f( 0.5, 0.5, 5.0 );
					ray.direction = vec3f( dx[ i ], 0.0, - 1.0 );
					var hit: ${ rayIntersectionResultStruct };
					let didHit = ${ bigData.fns.raycastFirstHit }( ray, &hit );
					${ output }[ i ] = select( 0u, u32( round( hit.dist * 100.0 ) ), didHit && ${ bigData.fns.raycastAnyHit }( ray ) );
				}
			}
		`(), 5 );
		bigData.dispose();
		return result;

	};

	// First hit queries written with "boundsDistanceFn" and with "intersectsBoundsFn", which both skip
	// the bounds beyond the closest hit so far. Returns the hit distance of every ray, or - 1, and the
	// total number of bounds tested by each.
	window.testBoundsDistance = async () => {

		const count = 64;
		const knot = new TorusKnotGeometry( 1, 0.35, 96, 12 );
		knot.boundsTree = new MeshBVH( knot );
		const knotData = new BVHComputeData( new Mesh( knot ) );
		await knotData.update();

		let seed = 1;
		const random = () => ( seed = ( Math.imul( seed, 1664525 ) + 1013904223 ) >>> 0 ) / 4294967296 - 0.5;
		const rays = new Float32Array( count * 8 );
		for ( let i = 0; i < count; i ++ ) {

			const origin = new Vector3( random(), random(), random() ).normalize().multiplyScalar( 4 );
			const direction = new Vector3( random(), random(), random() ).sub( origin ).normalize();
			rays.set( [ ...origin, 0, ...direction, 0 ], i * 8 );

		}

		const { getTriangleIndices, getVertexPosition } = knotData.fns;
		const resultStruct = new StructTypeNode( { dist: 'float', didHit: 'bool', boundsTests: 'uint' }, 'BoundsDistanceResult' );
		const boundsDistance = wgslTagFn`
			fn boundsDistance( ray: ${ rayStruct }, bounds: ${ bvhNodeBoundsStruct }, result: ptr<function, ${ resultStruct }> ) -> f32 {
				result.boundsTests += 1u;
				let boundsMin = vec3f( bounds.min[ 0 ], bounds.min[ 1 ], bounds.min[ 2 ] );
				let boundsMax = vec3f( bounds.max[ 0 ], bounds.max[ 1 ], bounds.max[ 2 ] );
				let t0 = ( boundsMin - ray.origin ) / ray.direction;
				let t1 = ( boundsMax - ray.origin ) / ray.direction;
				let enter = max( max( min( t0.x, t1.x ), min( t0.y, t1.y ) ), max( min( t0.z, t1.z ), 0.0 ) );
				let exit = min( min( max( t0.x, t1.x ), max( t0.y, t1.y ) ), max( t0.z, t1.z ) );
				return select( enter, - 1.0, exit < enter || ( result.didHit && enter >= result.dist ) );
			}
		`;
		const getQuery = useDistance => knotData.getShapecastFn( {
			shapeStruct: rayStruct,
			resultStruct,
			[ useDistance ? 'boundsDistanceFn' : 'intersectsBoundsFn' ]: useDistance ? boundsDistance : wgslTagFn`
				fn intersectsBounds( ray: ${ rayStruct }, bounds: ${ bvhNodeBoundsStruct }, result: ptr<function, ${ resultStruct }> ) -> u32 {
					return u32( ${ boundsDistance }( ray, bounds, result ) >= 0.0 );
				}
			`,
			intersectRangeFn: wgslTagFn`
				fn boundsDistanceRange( ray: ${ rayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ resultStruct }> ) -> bool {
					var didHit = false;
					for ( var ti = offset; ti < offset + count; ti ++ ) {
						let indices = ${ getTriangleIndices }( ti, indexOffset );
						let a = ${ getVertexPosition }( indices.x, attributesOffset );
						let b = ${ getVertexPosition }( indices.y, attributesOffset );
						let c = ${ getVertexPosition }( indices.z, attributesOffset );
						let hit = ${ intersectRayTriangle }( ray, a, b, c, 0.0 );
						if ( hit.didHit && ( ! result.didHit || hit.dist < result.dist ) ) {
							result.didHit = true;
							result.dist = hit.dist;
							didHit = true;
						}
					}
					return didHit;
				}
			`,
		} );

		const input = storage( new StorageBufferAttribute( rays, 4 ), 'vec4' ).toReadOnly();
		const run = async useDistance => {

			const bits = await readCompute( output => wgslTagFn`
				fn boundsDistanceRays() -> void {
					var boundsTests = 0u;
					for ( var i = 0u; i < ${ count }u; i ++ ) {
						var ray: ${ rayStruct };
						ray.origin = ${ input }[ i * 2u ].xyz;
						ray.direction = ${ input }[ i * 2u + 1u ].xyz;
						var result: ${ resultStruct };
						let didHit = ${ getQuery( useDistance ) }( ray, &result );
						${ output }[ i ] = bitcast<u32>( select( - 1.0, result.dist, didHit ) );
						boundsTests += result.boundsTests;
					}
					${ output }[ ${ count } ] = boundsTests;
				}
			`(), count + 1 );
			return { distances: Array.from( new Float32Array( new Uint32Array( bits.slice( 0, count ) ).buffer ) ), boundsTests: bits[ count ] };

		};

		const result = { distance: await run( true ), intersects: await run( false ) };
		knotData.dispose();
		return result;

	};

	// A ray from far away through a mesh that is a single point, so every quantized plane of its node
	// is at the same distance along the ray to f32 precision. Returns the number of nodes and leaves
	// traversed.
	window.testTinyNodeRay = async () => {

		const point = new BufferGeometry();
		point.setAttribute( 'position', new BufferAttribute( new Float32Array( [ 1, 2, 3, 1, 2, 3, 1, 2, 3 ] ), 3 ) );
		const pointData = new BVHComputeData( new Mesh( point ) );
		await pointData.update();

		const resultStruct = new StructTypeNode( { nodes: 'uint', leaves: 'uint' }, 'TinyNodeResult' );
		const query = pointData.getShapecastFn( {
			shapeStruct: traversalRayStruct,
			resultStruct,
			nodeDistanceFn: wgslTagFn`
				fn tinyNodeDistance( ray: ${ traversalRayStruct }, node: ${ bvhNodeStruct }, result: ptr<function, ${ resultStruct }> ) -> vec4f {
					result.nodes += 1u;
					return ${ rayNodeDistance }( ray, node );
				}
			`,
			intersectRangeFn: wgslTagFn`
				fn tinyNodeRange( ray: ${ traversalRayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ resultStruct }> ) -> bool {
					result.leaves += 1u;
					return false;
				}
			`,
		} );
		const result = await readCompute( output => wgslTagFn`
			fn tinyNodeRay() -> void {
				let ray = ${ toTraversalRay }( vec3f( 1.0, 2.0, 3.0 ) - vec3f( 4096.0 ), normalize( vec3f( 1.0 ) ), ${ FLT_MAX }, 1.0 );
				var result: ${ resultStruct };
				${ query }( ray, &result );
				${ output }[ 0 ] = result.nodes;
				${ output }[ 1 ] = result.leaves;
			}
		`(), 2 );
		pointData.dispose();
		return result;

	};

	// the seeded generator of the scene tests, of values in [ - 0.5, 0.5 )
	const createRandom = () => {

		let seed = 1;
		return () => ( seed = ( Math.imul( seed, 1664525 ) + 1013904223 ) >>> 0 ) / 4294967296 - 0.5;

	};

	// overlapping meshes of a geometry that are rotated and scaled, every other one mirrored
	const createScene = ( geometry, count ) => {

		const group = new Group();
		for ( let i = 0; i < count; i ++ ) {

			const mesh = new Mesh( geometry );
			mesh.position.set( i % 3 - 1, Math.floor( i / 3 ) - 0.5, 0 ).multiplyScalar( 1.5 );
			mesh.scale.set( i % 2 ? - 0.7 : 1.2, 0.5 + i % 3, 1.3 );
			mesh.rotation.set( i * 0.17, i * 0.31, 0.2 );
			group.add( mesh );

		}

		return group;

	};

	// Random rays against overlapping transformed meshes, some mirrored, before and after the meshes
	// move. Returns the number of rays that hit, how many disagree with the CPU on the hit or its
	// distance, and of the hits compared how many disagree on the normal, side, barycoord or indices,
	// with the bits of every result so the two triangle layouts can be compared.
	window.testSceneRays = async inlineTriangles => {

		const count = 512;
		const knot = new TorusKnotGeometry( 1, 0.35, 96, 12 );
		knot.boundsTree = new MeshBVH( knot );
		const group = createScene( knot, 6 );
		group.updateMatrixWorld( true );

		const random = createRandom();
		const rays = new Float32Array( count * 8 );
		for ( let i = 0; i < count; i ++ ) {

			const origin = new Vector3( random(), random(), random() ).multiplyScalar( 8 );
			const direction = new Vector3( random(), random(), random() ).normalize();
			rays.set( [ ...origin, 0, ...direction, 0 ], i * 8 );

		}

		const sceneData = new BVHComputeData( group, { inlineTriangles } );
		await sceneData.update();

		const input = storage( new StorageBufferAttribute( rays, 4 ), 'vec4' ).toReadOnly();
		const STRIDE = 13;
		const run = async () => {

			const bits = new Uint32Array( await readCompute( output => wgslTagFn`
				fn sceneRays() -> void {
					for ( var i = 0u; i < ${ count }u; i ++ ) {
						var ray: ${ rayStruct };
						ray.origin = ${ input }[ i * 2u ].xyz;
						ray.direction = ${ input }[ i * 2u + 1u ].xyz;
						var hit: ${ rayIntersectionResultStruct };
						let didHit = ${ sceneData.fns.raycastFirstHit }( ray, &hit );
						let base = i * ${ STRIDE }u;
						${ output }[ base ] = bitcast<u32>( select( -1.0, hit.dist, didHit ) );
						if ( ${ sceneData.fns.raycastAnyHit }( ray ) != didHit ) { ${ output }[ base ] = bitcast<u32>( -2.0 ); }
						let values = array<f32, 7>( hit.normal.x, hit.normal.y, hit.normal.z, hit.side, hit.barycoord.x, hit.barycoord.y, hit.barycoord.z );
						for ( var j = 0u; j < 7u; j ++ ) {
							${ output }[ base + 1u + j ] = bitcast<u32>( values[ j ] );
						}
						${ output }[ base + 8u ] = hit.objectIndex;
						for ( var j = 0u; j < 4u; j ++ ) {
							${ output }[ base + 9u + j ] = hit.indices[ j ];
						}
					}
				}
			`(), count * STRIDE ) );

			const values = new Float32Array( bits.buffer );
			let hits = 0, mismatches = 0, compared = 0, normalMismatches = 0, sideMismatches = 0, barycoordMismatches = 0, indexMismatches = 0;
			for ( let i = 0; i < count; i ++ ) {

				const ray = new Ray( new Vector3().fromArray( rays, i * 8 ), new Vector3().fromArray( rays, i * 8 + 4 ) );
				let expected = - 1, expectedHit = null;
				group.children.forEach( mesh => {

					const local = ray.clone().applyMatrix4( mesh.matrixWorld.clone().invert() );
					const hit = knot.boundsTree.raycastFirst( local, DoubleSide );
					if ( hit ) {

						const dist = hit.point.applyMatrix4( mesh.matrixWorld ).distanceTo( ray.origin );
						if ( expected < 0 || dist < expected ) {

							expected = dist;
							expectedHit = { ...hit, mesh, local };

						}

					}

				} );

				const base = i * STRIDE;
				hits += expected >= 0;
				mismatches += Math.abs( values[ base ] - expected ) > 1e-3;

				// Within f32 error of an edge the GPU and the CPU can hit either of the triangles that
				// share it, so the hits that near to one are not compared.
				if ( expectedHit === null || Math.min( ...expectedHit.barycoord ) < 1e-2 ) continue;

				// the hit normal faces the ray origin, and "side" is 1 for a front face of the geometry
				const { face, barycoord, faceIndex, mesh, local } = expectedHit;
				const isFront = face.normal.dot( local.direction ) < 0;
				const normal = face.normal.clone().applyNormalMatrix( new Matrix3().getNormalMatrix( mesh.matrixWorld ) );
				if ( normal.dot( ray.direction ) > 0 ) normal.negate();

				compared ++;

				// a unit normal from f32 positions is within ~1e-7, with room for how a GPU rounds
				normalMismatches += normal.distanceTo( new Vector3().fromArray( values, base + 1 ) ) > 1e-5;
				sideMismatches += values[ base + 4 ] !== ( isFront ? 1 : - 1 );

				// f32 error in the hit point is ~1e-6 on triangles ~0.05 wide, so ~1e-5 measured here
				barycoordMismatches += barycoord.distanceTo( new Vector3().fromArray( values, base + 5 ) ) > 1e-3;
				indexMismatches += [ sceneData.getObjectInfo( mesh ).objectIndex, face.a, face.b, face.c, faceIndex ].some( ( index, j ) => index !== bits[ base + 8 + j ] );

			}

			return { hits, mismatches, compared, normalMismatches, sideMismatches, barycoordMismatches, indexMismatches, bits: Array.from( bits ) };

		};

		const before = await run();
		group.children.forEach( ( mesh, i ) => mesh.position.x += i - 2.5 );
		group.updateMatrixWorld( true );
		sceneData.updateTransforms();
		const after = await run();
		sceneData.dispose();
		return { before, after };

	};

	// Random points against overlapping meshes that are rotated, scaled, mirrored and, for the last
	// two, lightly and strongly sheared, with the mesh "flattened" scaled to zero on an axis if given.
	// Returns how many closest point distances disagree with the nearest of every triangle on the CPU,
	// of the points compared how many disagree, of the results with one nearest triangle how many
	// disagree on the barycoord, normal, side or indices, and how many points are nearest to each mesh.
	window.testScenePoints = async ( inlineTriangles, flattened = - 1 ) => {

		const count = 256;
		const knot = new TorusKnotGeometry( 1, 0.35, 48, 8 );
		const group = createScene( knot, 8 );
		[ 0.3, 3 ].forEach( ( shear, i ) => {

			const mesh = group.children[ 6 + i ];
			mesh.updateMatrix();
			mesh.matrixAutoUpdate = false;
			mesh.matrix.multiply( new Matrix4().makeShear( shear, 0, 0, shear, 0, 0 ) );

		} );

		if ( flattened >= 0 ) group.children[ flattened ].scale.z = 0;
		group.updateMatrixWorld( true );

		const random = createRandom();
		const points = new Float32Array( count * 4 );
		for ( let i = 0; i < count; i ++ ) points.set( [ random() * 8, random() * 8, random() * 8, 0 ], i * 4 );

		const sceneData = new BVHComputeData( group, { inlineTriangles } );
		await sceneData.update();

		const input = storage( new StorageBufferAttribute( points, 4 ), 'vec4' ).toReadOnly();
		const STRIDE = 16;
		const bits = new Uint32Array( await readCompute( output => wgslTagFn`
			fn scenePoints() -> void {
				for ( var i = 0u; i < ${ count }u; i ++ ) {
					var result: ${ pointQueryResultStruct };
					let found = ${ sceneData.fns.closestPointToPoint }( ${ input }[ i ].xyz, &result );
					let base = i * ${ STRIDE }u;
					${ output }[ base ] = bitcast<u32>( select( -1.0, result.distanceSq, found ) );
					for ( var j = 0u; j < 3u; j ++ ) {
						${ output }[ base + 1u + j ] = bitcast<u32>( result.closestPoint[ j ] );
						${ output }[ base + 4u + j ] = bitcast<u32>( result.barycoord[ j ] );
						${ output }[ base + 7u + j ] = bitcast<u32>( result.faceNormal[ j ] );
					}
					${ output }[ base + 10u ] = bitcast<u32>( result.side );
					${ output }[ base + 11u ] = result.objectIndex;
					for ( var j = 0u; j < 4u; j ++ ) {
						${ output }[ base + 12u + j ] = result.faceIndices[ j ];
					}
				}
			}
		`(), count * STRIDE ) );
		const objectIndices = group.children.map( mesh => sceneData.getObjectInfo( mesh ).objectIndex );
		sceneData.dispose();

		// every triangle in world space
		const faceCount = knot.index.count / 3;
		const faceIndices = faceIndex => [ 0, 1, 2 ].map( j => knot.index.getX( faceIndex * 3 + j ) );
		const triangles = group.children.flatMap( mesh => {

			return Array.from( { length: faceCount }, ( _, faceIndex ) => {

				const triangle = new Triangle().setFromAttributeAndIndices( knot.attributes.position, ...faceIndices( faceIndex ) );
				triangle.a.applyMatrix4( mesh.matrixWorld );
				triangle.b.applyMatrix4( mesh.matrixWorld );
				triangle.c.applyMatrix4( mesh.matrixWorld );
				return triangle;

			} );

		} );

		// The distances are up to ~8 and measure within 1e-6 of the CPU here, and the points within
		// 1e-5. A triangle within TIE_DISTANCE of the nearest can be the nearest on the GPU.
		const DISTANCE_TOLERANCE = 1e-5, POINT_TOLERANCE = 1e-4, TIE_DISTANCE = 1e-5;

		// the barycoords measure within 2e-5 of the CPU on triangles ~0.1 wide, and the normals within 2e-6
		const BARYCOORD_TOLERANCE = 1e-3, NORMAL_TOLERANCE = 1e-4;
		const values = new Float32Array( bits.buffer );
		const point = new Vector3();
		const nearestCounts = group.children.map( () => 0 );
		let distanceMismatches = 0, compared = 0, pointMismatches = 0;
		let triangleCompared = 0, barycoordMismatches = 0, normalMismatches = 0, sideMismatches = 0, indexMismatches = 0;
		for ( let i = 0; i < count; i ++ ) {

			point.fromArray( points, i * 4 );
			const closestPoints = triangles.map( triangle => triangle.closestPointToPoint( point, new Vector3() ) );
			const distances = closestPoints.map( closestPoint => closestPoint.distanceTo( point ) );
			const nearest = distances.indexOf( Math.min( ...distances ) );

			const base = i * STRIDE;
			distanceMismatches += ! ( Math.abs( Math.sqrt( values[ base ] ) - distances[ nearest ] ) <= DISTANCE_TOLERANCE );
			nearestCounts[ Math.floor( nearest / faceCount ) ] ++;

			// the point is not compared where a triangle as near has its closest point elsewhere
			const isTie = distances.some( ( distance, j ) => distance - distances[ nearest ] < TIE_DISTANCE && closestPoints[ j ].distanceTo( closestPoints[ nearest ] ) > POINT_TOLERANCE / 2 );
			if ( isTie ) continue;

			compared ++;
			pointMismatches += ! ( closestPoints[ nearest ].distanceTo( new Vector3().fromArray( values, base + 1 ) ) <= POINT_TOLERANCE );

			// The rest of a result is of its triangle, which is not compared where another is as near:
			// on the edges and corners the triangles share.
			if ( distances.some( ( distance, j ) => j !== nearest && distance - distances[ nearest ] < TIE_DISTANCE ) ) continue;

			// the normal is of the triangle in world space, and "side" is 1 for a point in front of it
			const triangle = triangles[ nearest ];
			const faceIndex = nearest % faceCount;
			const barycoord = triangle.getBarycoord( closestPoints[ nearest ], new Vector3() );
			const normal = triangle.getNormal( new Vector3() );
			const side = Math.sign( normal.dot( point.clone().sub( closestPoints[ nearest ] ) ) );

			triangleCompared ++;
			barycoordMismatches += ! ( barycoord.distanceTo( new Vector3().fromArray( values, base + 4 ) ) <= BARYCOORD_TOLERANCE );
			normalMismatches += ! ( normal.distanceTo( new Vector3().fromArray( values, base + 7 ) ) <= NORMAL_TOLERANCE );
			sideMismatches += values[ base + 10 ] !== side;
			indexMismatches += [ objectIndices[ Math.floor( nearest / faceCount ) ], ...faceIndices( faceIndex ), faceIndex ].some( ( index, j ) => index !== bits[ base + 11 + j ] );

		}

		return { count, distanceMismatches, compared, pointMismatches, triangleCompared, barycoordMismatches, normalMismatches, sideMismatches, indexMismatches, nearestCounts };

	};

	// Far from the origin with a small near plane, where f32 error is largest. Returns the max
	// direction angle (radians), origin distance, and relative maxDist error against float64.
	window.testCameraRay = async orthographic => {

		const camera = orthographic ? new OrthographicCamera( - 16, 16, 9, - 9, 0.01, 10000 ) : new PerspectiveCamera( 60, 16 / 9, 0.01, 10000 );
		camera.coordinateSystem = renderer.coordinateSystem;
		camera.position.set( 6000, 3000, 7400 );
		camera.lookAt( 0, 0, 0 );
		camera.updateMatrixWorld();
		camera.updateProjectionMatrix();

		const ndcs = [ - 1, 0, 1 ].flatMap( x => [ - 1, 0, 1 ].map( y => [ x, y ] ) );
		const cameraToWorld = uniform( camera.matrixWorld );
		const inverseProjection = uniform( camera.projectionMatrixInverse );
		const bits = await readCompute( output => wgslTagFn`
			fn cameraRays() -> void {
				for ( var i = 0u; i < 9u; i ++ ) {
					let ndc = vec2f( f32( i / 3u ), f32( i % 3u ) ) - vec2f( 1.0 );
					let ray = ${ ndcToCameraRay }( ndc, ${ cameraToWorld }, ${ inverseProjection } );
					let values = array<f32, 7>( ray.origin.x, ray.origin.y, ray.origin.z, ray.direction.x, ray.direction.y, ray.direction.z, ray.maxDist );
					for ( var j = 0u; j < 7u; j ++ ) {
						${ output }[ i * 7u + j ] = bitcast<u32>( values[ j ] );
					}
				}
			}
		`(), ndcs.length * 7 );

		const values = new Float32Array( new Uint32Array( bits ).buffer );
		let direction = 0, origin = 0, maxDist = 0;
		ndcs.forEach( ( [ x, y ], i ) => {

			const near = new Vector3( x, y, 0 ).unproject( camera );
			const toFar = new Vector3( x, y, 1 ).unproject( camera ).sub( near );
			const v = values.subarray( i * 7, i * 7 + 7 );
			direction = Math.max( direction, new Vector3( v[ 3 ], v[ 4 ], v[ 5 ] ).angleTo( toFar ) );
			origin = Math.max( origin, new Vector3( v[ 0 ], v[ 1 ], v[ 2 ] ).distanceTo( near ) );
			maxDist = Math.max( maxDist, Math.abs( v[ 6 ] - toFar.length() ) / toFar.length() );

		} );
		return { direction, origin, maxDist };

	};

	// A layout with members smaller than vec4f. Returns every vertex read through getVertex, a
	// sampleTrianglePoint at each triangle's first corner, the raycast and closest point results and
	// every position read through getVertexPosition, with the CPU values.
	window.testGetVertex = async inlineTriangles => {

		const vertexGeometry = new BoxGeometry();
		vertexGeometry.clearGroups();
		const uv1 = vertexGeometry.attributes.uv.clone();
		uv1.array.forEach( ( v, i, arr ) => arr[ i ] = v + 100 );
		vertexGeometry.setAttribute( 'uv1', uv1 );
		const vertexData = new BVHComputeData( new Mesh( vertexGeometry ), { attributes: { uv: 'vec2f', position: 'vec3f', uv1: 'vec2f', normal: 'vec3f' }, inlineTriangles } );
		await vertexData.update();

		const { position, uv, normal } = vertexGeometry.attributes;
		const count = position.count;
		const triangle = vertexGeometry.index.array.slice( 0, 3 );
		const bits = await readCompute( output => wgslTagFn`
			fn vertices() -> void {
				for ( var i = 0u; i < ${ count }u; i ++ ) {
					let v = ${ vertexData.fns.getVertex }( i, ${ vertexData.storage.objects }[ 0 ].attributesOffset );
					let values = array<f32, 10>( v.position.x, v.position.y, v.position.z, v.uv.x, v.uv.y, v.uv1.x, v.uv1.y, v.normal.x, v.normal.y, v.normal.z );
					for ( var j = 0u; j < 10u; j ++ ) {
						${ output }[ i * 10u + j ] = bitcast<u32>( values[ j ] );
					}
				}
				let s = ${ vertexData.fns.sampleTrianglePoint }( vec3f( 1.0, 0.0, 0.0 ), vec3u( ${ triangle[ 0 ] }u, ${ triangle[ 1 ] }u, ${ triangle[ 2 ] }u ), ${ vertexData.storage.objects }[ 0 ].attributesOffset );
				let sampled = array<f32, 10>( s.position.x, s.position.y, s.position.z, s.uv.x, s.uv.y, s.uv1.x, s.uv1.y, s.normal.x, s.normal.y, s.normal.z );
				for ( var j = 0u; j < 10u; j ++ ) {
					${ output }[ ${ count * 10 }u + j ] = bitcast<u32>( sampled[ j ] );
				}
				var ray: ${ rayStruct };
				ray.origin = vec3f( 0.1, 0.1, 5.0 );
				ray.direction = vec3f( 0.0, 0.0, -1.0 );
				var hit: ${ rayIntersectionResultStruct };
				let didHit = ${ vertexData.fns.raycastFirstHit }( ray, &hit );
				${ output }[ ${ count * 10 + 10 }u ] = bitcast<u32>( select( -1.0, hit.dist, didHit ) );
				ray.maxDist = 4.4;
				${ output }[ ${ count * 10 + 11 }u ] = bitcast<u32>( select( 0.0, 1.0, ${ vertexData.fns.raycastAnyHit }( ray ) ) );
				ray.maxDist = 4.6;
				${ output }[ ${ count * 10 + 12 }u ] = bitcast<u32>( select( 0.0, 1.0, ${ vertexData.fns.raycastAnyHit }( ray ) ) );
				var point: ${ pointQueryResultStruct };
				let found = ${ vertexData.fns.closestPointToPoint }( ray.origin, &point );
				${ output }[ ${ count * 10 + 13 }u ] = bitcast<u32>( select( -1.0, point.distanceSq, found ) );
				for ( var i = 0u; i < ${ count }u; i ++ ) {
					let p = ${ vertexData.fns.getVertexPosition }( i, ${ vertexData.storage.objects }[ 0 ].attributesOffset );
					${ output }[ ${ count * 10 + 14 }u + i * 3u + 0u ] = bitcast<u32>( p.x );
					${ output }[ ${ count * 10 + 14 }u + i * 3u + 1u ] = bitcast<u32>( p.y );
					${ output }[ ${ count * 10 + 14 }u + i * 3u + 2u ] = bitcast<u32>( p.z );
				}
			}
		`(), count * 13 + 14 );

		const values = Array.from( new Float32Array( new Uint32Array( bits ).buffer ) );
		const expected = [];
		for ( let i = 0; i < count; i ++ ) {

			expected.push( position.getX( i ), position.getY( i ), position.getZ( i ), uv.getX( i ), uv.getY( i ), uv1.getX( i ), uv1.getY( i ), normal.getX( i ), normal.getY( i ), normal.getZ( i ) );

		}

		expected.push( ...expected.slice( triangle[ 0 ] * 10, triangle[ 0 ] * 10 + 10 ) );
		expected.push( 4.5, 0, 1, 4.5 * 4.5 );
		for ( let i = 0; i < count; i ++ ) {

			expected.push( position.getX( i ), position.getY( i ), position.getZ( i ) );

		}

		return { values, expected: expected.map( Math.fround ) };

	};

	// Normals and tangents packed as "oct16", uvs as "2x16float" and HDR colors as "4x16float". Returns every
	// vertex's normal, tangent, color and uv read through getVertex, the CPU values, and a raycast hit distance.
	window.testPackedAttributes = async () => {

		const geometry = new TorusKnotGeometry( 1, 0.4, 32, 8 );
		geometry.computeTangents();
		const { normal, tangent, uv } = geometry.attributes;
		const count = normal.count;
		for ( let i = 0; i < count; i += 2 ) {

			tangent.setW( i, - tangent.getW( i ) );

		}

		const colors = new Float32Array( count * 4 ).map( ( v, i ) => ( ( i * 7919 ) % 1000 ) / 125 - 0.5 );
		geometry.setAttribute( 'color', new BufferAttribute( colors, 4 ) );

		// aim the ray through the first triangle's centroid so it hits
		const { position } = geometry.attributes;
		const { index } = geometry;
		const centroid = new Vector3();
		for ( let k = 0; k < 3; k ++ ) {

			centroid.add( new Vector3().fromBufferAttribute( position, index.getX( k ) ).divideScalar( 3 ) );

		}

		const packedData = new BVHComputeData( new Mesh( geometry ), { attributes: { position: 'vec3f', normal: 'oct16', tangent: 'oct16', color: '4x16float', uv: '2x16float' } } );
		await packedData.update();

		const bits = await readCompute( output => wgslTagFn`
			fn vertices() -> void {
				for ( var i = 0u; i < ${ count }u; i ++ ) {
					let v = ${ packedData.fns.getVertex }( i, ${ packedData.storage.objects }[ 0 ].attributesOffset );
					let values = array<vec4f, 4>( v.normal, v.tangent, v.color, vec4f( v.uv, 0.0, 0.0 ) );
					for ( var j = 0u; j < 14u; j ++ ) {
						${ output }[ i * 14u + j ] = bitcast<u32>( values[ j / 4u ][ j % 4u ] );
					}
				}
				var ray: ${ rayStruct };
				ray.origin = vec3f( ${ centroid.x }, ${ centroid.y }, 5.0 );
				ray.direction = vec3f( 0.0, 0.0, -1.0 );
				var hit: ${ rayIntersectionResultStruct };
				let didHit = ${ packedData.fns.raycastFirstHit }( ray, &hit );
				${ output }[ ${ count * 14 }u ] = bitcast<u32>( select( -1.0, hit.dist, didHit ) );
			}
		`(), count * 14 + 1 );

		const values = Array.from( new Float32Array( new Uint32Array( bits ).buffer ) );
		const half = v => DataUtils.fromHalfFloat( DataUtils.toHalfFloat( v ) );
		const expected = [];
		for ( let i = 0; i < count; i ++ ) {

			expected.push(
				normal.getX( i ), normal.getY( i ), normal.getZ( i ), 1,
				tangent.getX( i ), tangent.getY( i ), tangent.getZ( i ), tangent.getW( i ),
				...[ ...colors.slice( i * 4, i * 4 + 4 ) ].map( half ),
				half( uv.getX( i ) ), half( uv.getY( i ) ),
			);

		}

		const hitDistance = new MeshBVH( geometry ).raycastFirst( new Ray( new Vector3( centroid.x, centroid.y, 5 ), new Vector3( 0, 0, - 1 ) ) ).distance;
		return { values, expected, count, hitDistance };

	};

	// An indexed and a non-indexed geometry in one scene, so each object reads its own block of the
	// geometry buffer. Returns every triangle's positions read through getTriangleIndices, how many
	// differ from the vertex and edges read through getTriangle, plus a first hit on each mesh and its
	// indices, with the CPU values.
	window.testTriangleIndices = async inlineTriangles => {

		// without groups each geometry is one bvh root, so each mesh is one object index
		const indexed = new BoxGeometry();
		const nonIndexed = new BoxGeometry( 2, 2, 2 ).toNonIndexed();
		indexed.clearGroups();
		nonIndexed.clearGroups();
		const triMeshes = [ new Mesh( indexed ), new Mesh( nonIndexed ) ];
		triMeshes[ 1 ].position.x = 5;
		triMeshes.forEach( mesh => mesh.updateMatrixWorld( true ) );
		const triData = new BVHComputeData( triMeshes, { attributes: { position: 'vec3f' }, inlineTriangles } );
		await triData.update();

		// both boxes have the same triangle count, so the objects can be read in either order
		const objectTriCount = indexed.index.count / 3;
		const triCount = ( indexed.index.count + nonIndexed.attributes.position.count ) / 3;
		const bits = await readCompute( output => wgslTagFn`
			fn triangles() -> void {
				var triangleMismatches = 0u;
				for ( var t = 0u; t < ${ triCount }u; t ++ ) {
					let objectIndex = t / ${ objectTriCount }u;
					let info = &${ triData.storage.objects }[ objectIndex ];
					let indices = ${ triData.fns.getTriangleIndices }( t % ${ objectTriCount }u, info.indexOffset );
					var positions: array<vec3f, 3>;
					for ( var k = 0u; k < 3u; k ++ ) {
						let p = ${ triData.fns.getVertexPosition }( indices[ k ], info.attributesOffset );
						positions[ k ] = p;
						${ output }[ t * 9u + k * 3u + 0u ] = bitcast<u32>( p.x );
						${ output }[ t * 9u + k * 3u + 1u ] = bitcast<u32>( p.y );
						${ output }[ t * 9u + k * 3u + 2u ] = bitcast<u32>( p.z );
					}

					// the corners of the boxes are sums of powers of two, so their edges are exact
					let tri = ${ triData.fns.getTriangle }( t % ${ objectTriCount }u, info.indexOffset, info.attributesOffset );
					triangleMismatches += u32( any( tri[ 0 ] != positions[ 1 ] - positions[ 0 ] ) || any( tri[ 1 ] != positions[ 2 ] - positions[ 0 ] ) || any( tri[ 2 ] != positions[ 0 ] ) );
				}
				${ output }[ ${ triCount * 9 + 8 }u ] = triangleMismatches;
				var ray: ${ rayStruct };
				ray.origin = vec3f( 0.1, 0.1, 5.0 );
				ray.direction = vec3f( 0.0, 0.0, -1.0 );
				for ( var m = 0u; m < 2u; m ++ ) {
					ray.origin.x = 0.1 + f32( m ) * 5.0;
					var hit: ${ rayIntersectionResultStruct };
					let didHit = ${ triData.fns.raycastFirstHit }( ray, &hit );
					let base = ${ triCount * 9 }u + m * 4u;
					${ output }[ base ] = bitcast<u32>( select( -1.0, hit.dist, didHit ) );
					let hitInfo = &${ triData.storage.objects }[ hit.objectIndex ];
					let expected = ${ triData.fns.getTriangleIndices }( hit.indices.w, hitInfo.indexOffset );
					${ output }[ base + 1u ] = u32( all( expected == hit.indices.xyz ) );
					let p = ${ triData.fns.getVertexPosition }( hit.indices.x, hitInfo.attributesOffset );
					${ output }[ base + 2u ] = bitcast<u32>( abs( p.x ) );
					${ output }[ base + 3u ] = bitcast<u32>( abs( p.z ) );
				}
			}
		`(), triCount * 9 + 9 );

		const values = new Float32Array( new Uint32Array( bits ).buffer );
		const toKey = triangle => Array.from( triangle ).join();
		const triangles = [];
		for ( let t = 0; t < triCount; t ++ ) {

			triangles.push( toKey( values.slice( t * 9, t * 9 + 9 ) ) );

		}

		const expectedTriangles = [];
		[ indexed, nonIndexed ].forEach( geo => {

			const { position } = geo.attributes;
			const count = geo.index ? geo.index.count : position.count;
			for ( let i = 0; i < count; i += 3 ) {

				const triangle = [];
				for ( let k = 0; k < 3; k ++ ) {

					const v = geo.index ? geo.index.getX( i + k ) : i + k;
					triangle.push( position.getX( v ), position.getY( v ), position.getZ( v ) );

				}

				expectedTriangles.push( toKey( triangle.map( Math.fround ) ) );

			}

		} );

		const hits = new Uint32Array( bits ).slice( triCount * 9 );
		const triangleMismatches = hits[ 8 ];
		const hitValues = values.slice( triCount * 9 );
		return {
			triangles: triangles.sort(),
			expectedTriangles: expectedTriangles.sort(),
			triangleMismatches,
			// distance, indices match getTriangleIndices, |x| and |z| of the hit triangle's first vertex
			hits: [ hitValues[ 0 ], hits[ 1 ], hitValues[ 2 ], hitValues[ 3 ], hitValues[ 4 ], hits[ 5 ], hitValues[ 6 ], hitValues[ 7 ] ],
		};

	};

	// Rays along each axis, and tilted off it by less than f32 resolves, onto grids of unit quads at
	// integer coordinates, so the bounds of the nodes lie on the grid lines and every sum is exact.
	// The origins are on, just inside and just outside those lines, the edges of the grids included.
	// Returns how many rays hit and how many disagree with the CPU on the first hit or on any hit.
	window.testAxisParallelRays = async ( inlineTriangles, offset ) => {

		const SIZE = 8;
		const positions = [];
		for ( let axis = 0; axis < 3; axis ++ ) {

			// each grid is clear of the rays onto the other two
			for ( let i = 0; i < SIZE; i ++ ) {

				for ( let j = 0; j < SIZE; j ++ ) {

					[[ 0, 0 ], [ 1, 0 ], [ 1, 1 ], [ 0, 0 ], [ 1, 1 ], [ 0, 1 ]].forEach( ( [ di, dj ] ) => {

						const vertex = [ 0, 0, 0 ];
						vertex[ axis ] = offset;
						vertex[ ( axis + 1 ) % 3 ] = offset + axis * 16 + i + di;
						vertex[ ( axis + 2 ) % 3 ] = offset + axis * 16 + j + dj;
						positions.push( ...vertex );

					} );

				}

			}

		}

		const geometry = new BufferGeometry();
		geometry.setAttribute( 'position', new BufferAttribute( new Float32Array( positions ), 3 ) );
		const bvh = geometry.boundsTree = new MeshBVH( geometry );
		const gridData = new BVHComputeData( new Mesh( geometry ), { inlineTriangles } );
		await gridData.update();

		// the grid lines with the floats on either side of them, and points within a quad
		const beside = line => {

			const step = Math.max( Math.abs( line ), 1 ) * 2 ** - 22;
			return [ line - step, line, line + step ];

		};

		const rays = [];
		for ( let axis = 0; axis < 3; axis ++ ) {

			const start = offset + axis * 16;
			const us = [ ...[ 0, 1, 4, SIZE ].flatMap( line => beside( start + line ) ), start + 2.25, start + 6.75 ];
			const vs = [ ...[ 0, 3, 4, SIZE ].flatMap( line => beside( start + line ) ), start + 3.5, start + 5.125 ];
			for ( const sign of [ 1, - 1 ] ) for ( const distance of [ 5, 1e3, 1e5 ] ) for ( const tilt of [ 0, 1e-30, 1e-12 ] ) for ( const u of us ) for ( const v of vs ) {

				// tilted towards the middle of the grid, so a ray stays on its side of a grid line
				const origin = [ 0, 0, 0 ];
				const direction = [ 0, 0, 0 ];
				origin[ axis ] = offset - sign * distance;
				origin[ ( axis + 1 ) % 3 ] = u;
				origin[ ( axis + 2 ) % 3 ] = v;
				direction[ axis ] = sign;
				direction[ ( axis + 1 ) % 3 ] = u < start + SIZE / 2 ? tilt : - tilt;
				direction[ ( axis + 2 ) % 3 ] = v < start + SIZE / 2 ? tilt : - tilt;
				rays.push( ...origin, 0, ...direction, 0 );

			}

		}

		const rayArray = new Float32Array( rays );
		const count = rayArray.length / 8;
		const input = storage( new StorageBufferAttribute( rayArray, 4 ), 'vec4' ).toReadOnly();
		const bits = new Uint32Array( await readCompute( output => wgslTagFn`
			fn axisParallelRays() -> void {
				for ( var i = 0u; i < ${ count }u; i ++ ) {
					var ray: ${ rayStruct };
					ray.origin = ${ input }[ i * 2u ].xyz;
					ray.direction = ${ input }[ i * 2u + 1u ].xyz;
					var hit: ${ rayIntersectionResultStruct };
					let didHit = ${ gridData.fns.raycastFirstHit }( ray, &hit );
					${ output }[ i * 2u ] = bitcast<u32>( select( -1.0, hit.dist, didHit ) );
					${ output }[ i * 2u + 1u ] = u32( ${ gridData.fns.raycastAnyHit }( ray ) );
				}
			}
		`(), count * 2 ) );
		gridData.dispose();

		const distances = new Float32Array( bits.buffer );
		let hits = 0, firstHitMismatches = 0, anyHitMismatches = 0;
		for ( let i = 0; i < count; i ++ ) {

			const ray = new Ray( new Vector3().fromArray( rayArray, i * 8 ), new Vector3().fromArray( rayArray, i * 8 + 4 ) );
			const expected = bvh.raycastFirst( ray, DoubleSide )?.distance ?? - 1;
			hits += expected >= 0;
			firstHitMismatches += Math.abs( distances[ i * 2 ] - expected ) > 1e-6 * Math.abs( expected );
			anyHitMismatches += bits[ i * 2 + 1 ] !== Number( expected >= 0 );

		}

		return { count, hits, firstHitMismatches, anyHitMismatches };

	};

	// Returns the WGSL "closestPointToTriangle" barycoord for every point, as 3 floats per point.
	window.testClosestPointToTriangle = async ( triangle, points ) => {

		const values = new Float32Array( [ ...triangle, ...points ] );
		const input = storage( new StorageBufferAttribute( values, 1 ), 'float', values.length ).toReadOnly();
		const bits = await readCompute( output => wgslTagFn`
			fn closestPoints() -> void {
				let a = vec3f( ${ input }[ 0 ], ${ input }[ 1 ], ${ input }[ 2 ] );
				let b = vec3f( ${ input }[ 3 ], ${ input }[ 4 ], ${ input }[ 5 ] );
				let c = vec3f( ${ input }[ 6 ], ${ input }[ 7 ], ${ input }[ 8 ] );
				for ( var i = 0u; i < ${ points.length }u; i += 3u ) {
					let p = vec3f( ${ input }[ i + 9u ], ${ input }[ i + 10u ], ${ input }[ i + 11u ] );
					let barycoord = ${ closestPointToTriangle }( p, a, b, c );
					${ output }[ i ] = bitcast<u32>( barycoord.x );
					${ output }[ i + 1u ] = bitcast<u32>( barycoord.y );
					${ output }[ i + 2u ] = bitcast<u32>( barycoord.z );
				}
			}
		`(), points.length );

		return Array.from( new Float32Array( new Uint32Array( bits ).buffer ) );

	};

	window.ready = true;

}

init().catch( error => {

	window.initError = error.message;
	console.error( error );

} );

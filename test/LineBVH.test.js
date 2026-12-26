import {
	LineSegments,
	Line,
	LineLoop,
	BufferGeometry,
	Scene,
	Raycaster,
	Float32BufferAttribute,
	Uint16BufferAttribute,
	Group,
	Vector3,
	REVISION,
} from 'three';
import {
	acceleratedRaycast,
	computeBoundsTree,
	disposeBoundsTree,
	LineBVH,
	LineLoopBVH,
	LineSegmentsBVH,
	validateBounds,
} from 'three-mesh-bvh';
import { random, randomizeObjectTransform, runTestMatrix, setSeed } from './utils.js';

Line.prototype.raycast = acceleratedRaycast;
LineLoop.prototype.raycast = acceleratedRaycast;
LineSegments.prototype.raycast = acceleratedRaycast;
BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;

runTestMatrix( {
	indexed: [ true, false ],
	raycastThreshold: [ 0.01, 0.1 ],
	type: [ LineSegmentsBVH, LineLoopBVH, LineBVH ],
}, ( desc, options ) => {

	// The structure of the Line raycast results has changed in previous versions
	if ( REVISION >= 175 ) {

		describe( `Running with Options: { ${ desc } }`, () => runSuiteWithOptions( options ) );

	} else {

		describe.skip( 'Skipping tests due to three.js revision' );

	}

} );

// The structure of the raycast results has changed in previous versions
describe.skipIf( parseInt( REVISION ) < 175 )( 'Raycast threshold scale', () => {

	// the bvh must scale the threshold the same way Line.raycast does in the installed three.js version
	const cases = [
		{ name: 'non-uniform object scale', objectScale: [ 1, 1, 0.5 ], parentScale: 1, offset: 0.11 },
		{ name: 'scaled parent', objectScale: [ 1, 1, 1 ], parentScale: 2, offset: 0.15 },
	];

	for ( const { name, objectScale, parentScale, offset } of cases ) {

		it( `matches three.js with a ${ name }`, () => {

			const geometry = new BufferGeometry();
			geometry.setAttribute( 'position', new Float32BufferAttribute( [ 0, 0, 0, 1, 0, 0 ], 3 ) );
			geometry.computeBoundsTree( { type: LineSegmentsBVH } );
			const bvh = geometry.boundsTree;

			const lineSegments = new LineSegments( geometry );
			lineSegments.scale.set( ...objectScale );

			const parent = new Group();
			parent.scale.setScalar( parentScale );
			parent.add( lineSegments );
			parent.updateMatrixWorld( true );

			// passes over the middle of the segment, "offset" away from it in world units
			const raycaster = new Raycaster( new Vector3( 0.5 * parentScale, offset, - 1 ), new Vector3( 0, 0, 1 ) );
			raycaster.params.Line.threshold = 0.1;

			const bvhHits = raycaster.intersectObject( lineSegments );

			geometry.boundsTree = null;
			const ogHits = raycaster.intersectObject( lineSegments );
			geometry.boundsTree = bvh;

			expect( bvhHits ).toEqual( ogHits );

		} );

	}

} );

describe.skipIf( parseInt( REVISION ) < 175 )( 'LineLoopBVH draw range', () => {

	// the loop closes back to the first vertex of the draw range like LineLoop.raycast
	const cases = [
		{ name: 'a limited draw range', start: 1, count: 3, hit: [ 3, 1 ], miss: [ 3, 4 ] },
		{ name: 'a draw range that starts after the first vertex', start: 2, count: Infinity, hit: [ 5, 2 ], miss: [ 5, 0 ] },
	];

	for ( const indexed of [ false, true ] ) {

		for ( const { name, start, count, hit, miss } of cases ) {

			it( `closes the loop with ${ name } and indexed: ${ indexed }`, () => {

				// six points on a unit circle
				const positions = [];
				for ( let i = 0; i < 6; i ++ ) {

					positions.push( Math.cos( i * Math.PI / 3 ), Math.sin( i * Math.PI / 3 ), 0 );

				}

				const geometry = new BufferGeometry();
				geometry.setAttribute( 'position', new Float32BufferAttribute( positions, 3 ) );
				if ( indexed ) {

					geometry.setIndex( [ 0, 1, 2, 3, 4, 5 ] );

				}

				geometry.setDrawRange( start, count );
				geometry.computeBoundsTree( { type: LineLoopBVH } );
				const bvh = geometry.boundsTree;

				const lineLoop = new LineLoop( geometry );
				lineLoop.updateMatrixWorld();

				const raycaster = new Raycaster();
				raycaster.params.Line.threshold = 0.01;

				// casts through the middle of the segment between the two given vertices
				const castThrough = ( [ a, b ] ) => {

					const point = new Vector3().fromArray( positions, a * 3 )
						.add( new Vector3().fromArray( positions, b * 3 ) )
						.multiplyScalar( 0.5 );

					raycaster.ray.origin.copy( point ).setZ( 1 );
					raycaster.ray.direction.set( 0, 0, - 1 );

					geometry.boundsTree = bvh;
					const bvhHits = raycaster.intersectObject( lineLoop );

					geometry.boundsTree = null;
					const ogHits = raycaster.intersectObject( lineLoop );

					expect( bvhHits ).toEqual( ogHits );
					return bvhHits;

				};

				expect( castThrough( hit ).map( h => h.index ) ).toEqual( [ hit[ 0 ] ] );
				expect( castThrough( miss ) ).toHaveLength( 0 );

			} );

		}

	}

} );

describe.skipIf( parseInt( REVISION ) < 175 )( 'LineBVH empty range', () => {

	const cases = [
		{ name: 'no vertices', vertices: 0, start: 0, count: Infinity },
		{ name: 'an empty draw range', vertices: 6, start: 2, count: 0 },
		{ name: 'a single vertex draw range', vertices: 6, start: 2, count: 1 },
	];

	for ( const indexed of [ false, true ] ) {

		for ( const { name, vertices, start, count } of cases ) {

			it( `builds with ${ name } and indexed: ${ indexed }`, () => {

				const positions = [];
				for ( let i = 0; i < vertices; i ++ ) {

					positions.push( i, 0, 0 );

				}

				const geometry = new BufferGeometry();
				geometry.setAttribute( 'position', new Float32BufferAttribute( positions, 3 ) );
				if ( indexed ) {

					geometry.setIndex( Array.from( { length: vertices }, ( v, i ) => i ) );

				}

				geometry.setDrawRange( start, count );
				geometry.computeBoundsTree( { type: LineBVH } );

				const line = new Line( geometry );
				line.updateMatrixWorld();

				const raycaster = new Raycaster( new Vector3( 2.5, 0, 1 ), new Vector3( 0, 0, - 1 ) );
				raycaster.params.Line.threshold = 0.1;

				const bvhHits = raycaster.intersectObject( line );
				geometry.boundsTree = null;
				const ogHits = raycaster.intersectObject( line );

				expect( bvhHits ).toEqual( ogHits );
				expect( bvhHits ).toHaveLength( 0 );

			} );

		}

	}

} );

function runSuiteWithOptions( options ) {

	const transformSeed = Math.floor( Math.random() * 1e10 );
	describe( `Transform Seed : ${ transformSeed }`, () => {

		let scene, raycaster, object, geometry, bvh;

		beforeAll( () => {

			// Create line segments geometry
			const segmentCount = 5;
			const vertexCount = segmentCount * 2;
			const positions = new Float32Array( vertexCount * 3 );
			const indices = options.indexed ? new Uint16Array( vertexCount ) : null;

			setSeed( transformSeed );

			// Generate random line segments in a sphere
			for ( let i = 0; i < segmentCount; i ++ ) {

				// Start point of line segment
				const theta1 = random() * Math.PI * 2;
				const phi1 = Math.acos( 2 * random() - 1 );
				const r1 = Math.cbrt( random() ) * 5;

				const v1Index = i * 2;
				positions[ v1Index * 3 + 0 ] = r1 * Math.sin( phi1 ) * Math.cos( theta1 );
				positions[ v1Index * 3 + 1 ] = r1 * Math.sin( phi1 ) * Math.sin( theta1 );
				positions[ v1Index * 3 + 2 ] = r1 * Math.cos( phi1 );

				// End point of line segment (nearby point)
				const theta2 = theta1 + ( random() - 0.5 ) * 0.5;
				const phi2 = phi1 + ( random() - 0.5 ) * 0.5;
				const r2 = r1 + ( random() - 0.5 ) * 0.5;

				const v2Index = i * 2 + 1;
				positions[ v2Index * 3 + 0 ] = r2 * Math.sin( phi2 ) * Math.cos( theta2 );
				positions[ v2Index * 3 + 1 ] = r2 * Math.sin( phi2 ) * Math.sin( theta2 );
				positions[ v2Index * 3 + 2 ] = r2 * Math.cos( phi2 );

				if ( indices ) {

					indices[ v1Index ] = v1Index;
					indices[ v2Index ] = v2Index;

				}

			}

			geometry = new BufferGeometry();
			geometry.setAttribute( 'position', new Float32BufferAttribute( positions, 3 ) );

			if ( indices ) {

				geometry.setIndex( new Uint16BufferAttribute( indices, 1 ) );

			}

			geometry.computeBoundsTree( options );

			bvh = geometry.boundsTree;

			if ( options.type === LineSegmentsBVH ) {

				object = new LineSegments( geometry );

			} else if ( options.type === LineBVH ) {

				object = new Line( geometry );

			} else if ( options.type === LineLoopBVH ) {

				object = new LineLoop( geometry );

			}

			scene = new Scene();
			scene.add( object );

			raycaster = new Raycaster();
			raycaster.params.Line.threshold = options.raycastThreshold;

			setSeed( transformSeed );
			random();

			randomizeObjectTransform( object );

		} );

		for ( let i = 0; i < 100; i ++ ) {

			const raySeed = Math.floor( Math.random() * 1e10 );
			it( `Cast ${ i } Seed : ${ raySeed }`, () => {

				setSeed( raySeed );
				random();

				raycaster.ray.origin.randomDirection().multiplyScalar( 10 );
				raycaster.ray.direction.copy( raycaster.ray.origin ).multiplyScalar( - 1 ).normalize();

				geometry.boundsTree = bvh;
				raycaster.firstHitOnly = false;
				const bvhHits = raycaster.intersectObject( object );

				geometry.boundsTree = bvh;
				raycaster.firstHitOnly = true;
				const firstHit = raycaster.intersectObject( object );

				geometry.boundsTree = null;
				raycaster.firstHitOnly = false;
				const ogHits = raycaster.intersectObject( object );

				expect( validateBounds( bvh ) ).toBeTruthy();
				expect( ogHits ).toEqual( bvhHits );
				expect( ogHits[ 0 ] ).toEqual( firstHit[ 0 ] );

			} );

		}

	} );

}


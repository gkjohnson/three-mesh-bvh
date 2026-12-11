import puppeteer from 'puppeteer';
import { createServer } from 'vite';
import { Triangle, Vector3 } from 'three';

// Opt in with BVH_WEBGPU_TESTS=1 npm test -- test/WebGPU.Shapecast.test.js.
// These tests require a real hardware adapter, with no software fallback.
describe.skipIf( ! process.env.BVH_WEBGPU_TESTS )( 'WebGPU shapecast', () => {

	let browser, page, server;
	const errors = [];
	const warnings = [];

	beforeAll( async () => {

		server = await createServer( { configFile: false, root: process.cwd(), server: { port: 0 } } );
		await server.listen();
		browser = await puppeteer.launch( { headless: true, args: [ '--enable-unsafe-webgpu' ] } );
		page = await browser.newPage();
		page.on( 'pageerror', error => errors.push( error.message ) );
		page.on( 'console', message => {

			if ( message.type() === 'error' ) errors.push( message.text() );
			if ( message.type() === 'warn' ) warnings.push( message.text() );

		} );
		await page.goto( `http://localhost:${ server.httpServer.address().port }/test/webgpu/shapecast.html` );
		await page.waitForFunction( () => window.ready || window.initError, { timeout: 20000 } );
		const initError = await page.evaluate( () => window.initError );
		if ( initError ) throw new Error( initError );
		console.log( 'WebGPU adapter:', await page.evaluate( () => window.adapterInfo ) );

	}, 30000 );

	afterAll( async () => {

		await browser?.close();
		await server?.close();

	} );

	it( 'preserves boolean hit and miss callbacks across the entire traversal', async () => {

		const miss = await page.evaluate( () => window.testShapecast( true, false, 0 ) );
		const hit = await page.evaluate( () => window.testShapecast( true, true, 0 ) );
		expect( miss[ 1 ] ).toBeGreaterThan( 3 );
		expect( miss ).toEqual( [ 0, miss[ 1 ], 0, 2, 0 ] );
		expect( hit ).toEqual( [ 1, miss[ 1 ], 2, 2, 0 ] );

	} );

	it( 'continues for uint hits and misses', async () => {

		const boolHit = await page.evaluate( () => window.testShapecast( true, true, 0 ) );
		const uintHit = await page.evaluate( () => window.testShapecast( false, true, 0 ) );
		const boolMiss = await page.evaluate( () => window.testShapecast( true, false, 0 ) );
		const uintMiss = await page.evaluate( () => window.testShapecast( false, false, 0 ) );
		expect( uintHit ).toEqual( boolHit );
		expect( uintMiss ).toEqual( boolMiss );

	} );

	it.each( [ 1, 3 ] )( 'stops after %i leaf callbacks and finalizes the active BLAS once', async stopAfter => {

		// Earlier leaves report hits; only STOP_TRAVERSAL may stop the query.
		const result = await page.evaluate( count => window.testShapecast( false, true, count ), stopAfter );
		expect( result ).toEqual( [ 1, stopAfter, 1, 1, 0 ] );
		// A stop after earlier misses must also report a hit and run both hooks.
		const afterMisses = await page.evaluate( count => window.testShapecast( false, false, count ), stopAfter );
		expect( afterMisses ).toEqual( result );

	} );

	it( 'can stop in a later object after accumulating earlier hits', async () => {

		const full = await page.evaluate( () => window.testShapecast( false, true, 0 ) );
		const stopAfter = full[ 1 ] / 2 + 1;
		const result = await page.evaluate( count => window.testShapecast( false, true, count ), stopAfter );
		expect( result ).toEqual( [ 1, stopAfter, 2, 2, 0 ] );

	} );

	it( 'skips an object when transformShapeFn returns false', async () => {

		const full = await page.evaluate( () => window.testShapecast( true, true, 0 ) );
		const result = await page.evaluate( () => window.testShapecast( true, true, 0, 0 ) );
		expect( result ).toEqual( [ 1, full[ 1 ] / 2, 1, 1, 0 ] );

	} );

	it( 'supports closest-hit and any-hit together, transforms, misses, and exclusive maxDist', async () => {

		const result = await page.evaluate( () => window.testRays() );
		expect( result ).toEqual( [ 1, 1, 300, 0, 0, 1, 0, 0, 1, 3 ] );
		expect( errors ).toEqual( [] );

	} );

	it( 'hits with direction components too small for the quantized node step', async () => {

		const result = await page.evaluate( () => window.testTinyDirectionRays() );
		expect( result ).toEqual( [ 450, 450, 450, 450, 450 ] );
		expect( errors ).toEqual( [] );

	} );

	it.each( [
		[ false, 0 ], [ false, 4096 ], [ true, 0 ], [ true, 4096 ],
	] )( 'matches CPU raycasts for axis-parallel rays that start on, just inside and just outside the bounds of nodes (inlineTriangles: %s, offset: %i)', async ( inlineTriangles, offset ) => {

		const result = await page.evaluate( ( ...args ) => window.testAxisParallelRays( ...args ), inlineTriangles, offset );
		expect( result.hits ).toBeGreaterThan( result.count / 4 );
		expect( result.hits ).toBeLessThan( result.count );
		expect( result ).toMatchObject( { firstHitMismatches: 0, anyHitMismatches: 0 } );
		expect( errors ).toEqual( [] );

	} );

	it.each( [ false, true ] )( 'matches the distance, point, barycoord, normal, side and indices of the CPU closest point to rotated, scaled, mirrored and sheared meshes (inlineTriangles: %s)', async inlineTriangles => {

		const result = await page.evaluate( inline => window.testScenePoints( inline ), inlineTriangles );
		expect( result.compared ).toBeGreaterThan( 200 );
		expect( result.triangleCompared ).toBeGreaterThan( 100 );
		expect( result ).toMatchObject( { distanceMismatches: 0, pointMismatches: 0, barycoordMismatches: 0, normalMismatches: 0, sideMismatches: 0, indexMismatches: 0 } );
		expect( errors ).toEqual( [] );

	} );

	it( 'finds the closest point among meshes when one is flattened by a scale of zero, whose matrix has no inverse', async () => {

		// the flattened mesh is the nearest to some of the points, and is traversed for the others
		const result = await page.evaluate( () => window.testScenePoints( false, 4 ) );
		expect( result.nearestCounts[ 4 ] ).toBeGreaterThan( 5 );
		expect( result.compared ).toBeGreaterThan( 200 );
		expect( result ).toMatchObject( { distanceMismatches: 0, pointMismatches: 0 } );
		expect( errors ).toEqual( [] );

	} );

	it( 'finds the same hits with boundsDistanceFn as with intersectsBoundsFn, testing fewer bounds.', async () => {

		const { distance, intersects } = await page.evaluate( () => window.testBoundsDistance() );
		expect( distance.distances.filter( dist => dist >= 0 ).length ).toBeGreaterThan( 20 );
		expect( distance.distances ).toEqual( intersects.distances );

		// the nearest bounds are traversed first, so more of the others are beyond the closest hit
		expect( distance.boundsTests ).toBeLessThan( intersects.boundsTests );
		expect( errors ).toEqual( [] );

	} );

	it( 'does not traverse the unused children of a node too small for the precision of the ray distance.', async () => {

		// the root of the TLAS and of the mesh, and its one leaf
		const result = await page.evaluate( () => window.testTinyNodeRay() );
		expect( result ).toEqual( [ 2, 1 ] );
		expect( errors ).toEqual( [] );

	} );

	it.each( [ false, true ] )( 'matches the distance, normal, side, barycoord and indices of CPU raycasts against overlapping meshes, before and after their transforms update (inlineTriangles: %s)', async inlineTriangles => {

		const { before, after } = await page.evaluate( inline => window.testSceneRays( inline ), inlineTriangles );
		expect( before.hits ).toBeGreaterThan( 50 );
		expect( after.hits ).toBeGreaterThan( 50 );
		for ( const result of [ before, after ] ) {

			expect( result.compared ).toBeGreaterThan( 50 );
			expect( result ).toMatchObject( { mismatches: 0, normalMismatches: 0, sideMismatches: 0, barycoordMismatches: 0, indexMismatches: 0 } );

		}

		expect( errors ).toEqual( [] );

	} );

	it( 'returns the same first hits with and without "inlineTriangles"', async () => {

		const indexed = await page.evaluate( () => window.testSceneRays( false ) );
		const inline = await page.evaluate( () => window.testSceneRays( true ) );
		for ( const key of [ 'before', 'after' ] ) {

			// A result is its distance, normal, side, barycoord, object and indices. All but the normal
			// are the same bits: a GPU does not have to round the edges it subtracts for the cross
			// product as the stored ones are, so the normal can differ in its last bits.
			const STRIDE = 13;
			const isNormal = ( value, i ) => i % STRIDE >= 1 && i % STRIDE <= 3;
			const indexedBits = new Uint32Array( indexed[ key ].bits );
			const inlineBits = new Uint32Array( inline[ key ].bits );
			expect( inlineBits.filter( ( ...args ) => ! isNormal( ...args ) ) ).toEqual( indexedBits.filter( ( ...args ) => ! isNormal( ...args ) ) );

			const indexedNormals = new Float32Array( indexedBits.buffer ).filter( isNormal );
			const inlineNormals = new Float32Array( inlineBits.buffer ).filter( isNormal );
			expect( Math.max( ...indexedNormals.map( ( value, i ) => Math.abs( value - inlineNormals[ i ] ) ) ) ).toBeLessThan( 1e-6 );

		}

		expect( errors ).toEqual( [] );

	} );

	it.each( [ false, true ] )( 'reads vertices packed without padding through getVertex, getVertexPosition, sampleTrianglePoint, raycasts and the closest point (inlineTriangles: %s)', async inlineTriangles => {

		const { values, expected } = await page.evaluate( inline => window.testGetVertex( inline ), inlineTriangles );
		expect( values ).toEqual( expected );
		expect( errors ).toEqual( [] );

	} );

	it( 'unpacks "oct16" normals and tangents, "2x16float" uvs and "4x16float" colors through getVertex', async () => {

		const { values, expected, count, hitDistance } = await page.evaluate( () => window.testPackedAttributes() );
		let maxAngle = 0;
		for ( let i = 0; i < count; i ++ ) {

			for ( const k of [ 0, 4 ] ) {

				const o = i * 14 + k;
				const a = values.slice( o, o + 3 );
				const b = expected.slice( o, o + 3 );
				const dot = ( a[ 0 ] * b[ 0 ] + a[ 1 ] * b[ 1 ] + a[ 2 ] * b[ 2 ] ) / Math.hypot( ...a ) / Math.hypot( ...b );
				maxAngle = Math.max( maxAngle, Math.acos( Math.min( dot, 1 ) ) );
				expect( values[ o + 3 ] ).toBe( expected[ o + 3 ] );

			}

			expect( values.slice( i * 14 + 8, i * 14 + 14 ) ).toEqual( expected.slice( i * 14 + 8, i * 14 + 14 ) );

		}

		// the 16 / 15 bit octahedral encoding is accurate to about 1e-4 radians
		expect( maxAngle ).toBeLessThan( 2e-4 );
		expect( values[ count * 14 ] ).toBeCloseTo( hitDistance, 5 );
		expect( errors ).toEqual( [] );

	} );

	it.each( [ false, true ] )( 'reads the triangles of an indexed and a non-indexed geometry in one scene through getTriangleIndices and getTriangle (inlineTriangles: %s)', async inlineTriangles => {

		const { triangles, expectedTriangles, triangleMismatches, hits } = await page.evaluate( inline => window.testTriangleIndices( inline ), inlineTriangles );
		expect( triangles ).toEqual( expectedTriangles );
		expect( triangleMismatches ).toBe( 0 );

		// the unit box's front face is at z = 0.5, the size 2 box's at z = 1
		const [ distA, matchA, xA, zA, distB, matchB, xB, zB ] = hits;
		expect( distA ).toBeCloseTo( 4.5, 5 );
		expect( distB ).toBeCloseTo( 4, 5 );
		expect( [ matchA, xA, zA, matchB, xB, zB ] ).toEqual( [ 1, 0.5, 0.5, 1, 1, 1 ] );
		expect( errors ).toEqual( [] );

	} );

	it( 'matches Triangle.closestPointToPoint in every Voronoi region of an obtuse triangle', async () => {

		// obtuse at "b", so a point beside the "bc" edge can also be past the "ab" edge
		const triangle = new Triangle( new Vector3( 0, 0, 0 ), new Vector3( 4, 0, 0 ), new Vector3( 5, 1, 0 ) );
		const points = [
			[ - 1, - 1, 0.5 ], [ 4.5, - 1, 0.5 ], [ 6, 2, 0.5 ], // vertices a, b, c
			[ 2, - 1, 0.5 ], [ 6, - 0.5, 0.5 ], [ 2, 2, 0.5 ], // edges ab, bc, ca
			[ 3.5, 0.25, 1 ], // face
		];
		const barycoords = await page.evaluate(
			( t, p ) => window.testClosestPointToTriangle( t, p ),
			[ triangle.a, triangle.b, triangle.c ].flatMap( v => v.toArray() ), points.flat(),
		);

		const expected = new Vector3();
		const actual = new Vector3();
		points.forEach( ( point, i ) => {

			const [ u, v, w ] = barycoords.slice( i * 3 );
			triangle.closestPointToPoint( actual.fromArray( point ), expected );
			actual.set( 0, 0, 0 ).addScaledVector( triangle.a, u ).addScaledVector( triangle.b, v ).addScaledVector( triangle.c, w );

			// the shader works in f32
			expect( actual.distanceTo( expected ), `point ${ point }` ).toBeLessThan( 1e-5 );

		} );
		expect( errors ).toEqual( [] );

	} );

	it.each( [ false, true ] )( 'builds precise camera rays far from the origin (orthographic: %s)', async orthographic => {

		// one pixel of a 1080p, 60 degree view is ~1e-3 radians
		const { direction, origin, maxDist } = await page.evaluate( o => window.testCameraRay( o ), orthographic );
		expect( direction ).toBeLessThan( 1e-5 );

		// f32 spacing is ~1e-3 at 1e4 units. maxDist is limited by the f32 inverse projection, not
		// this function: ~0.8% for this near / far, and it grows with far / near
		expect( origin ).toBeLessThan( 2e-3 );
		expect( maxDist ).toBeLessThan( 2e-2 );
		expect( errors ).toEqual( [] );

	} );

} );

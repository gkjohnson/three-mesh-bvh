import { SkinnedMesh, AnimationMixer, Raycaster, MeshBasicMaterial, Mesh, SphereGeometry, BufferAttribute } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { validateBounds, SkinnedMeshBVH } from 'three-mesh-bvh';
import { skinnedMeshAcceleratedRaycast } from '../example/src/BVHRaycastUtils.js';
import { random, runTestMatrix, setSeed } from './utils.js';
import fs from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// GLTFLoader accesses `self` and `self.URL` when building object URLs for embedded textures
globalThis.self = globalThis;

// ImageBitmapLoader calls createImageBitmap on the fetched blob; stub it so no canvas is needed
globalThis.createImageBitmap = async () => ( { width: 1, height: 1, close() {} } );

SkinnedMesh.prototype.raycast = skinnedMeshAcceleratedRaycast;

const __dirname = path.dirname( fileURLToPath( import.meta.url ) );
const glbPath = path.join( __dirname, 'data', 'Soldier.glb' );

runTestMatrix( {
	indirect: [ false, true ],
}, ( desc, options ) => {

	describe( `Running with Options: { ${ desc } }`, () => runSuiteWithOptions( options ) );

} );

runTestMatrix( {
	indirect: [ false, true ],
}, ( desc, options ) => {

	it( `should match the three.js raycast of a mesh with morph targets with { ${ desc } }`, () => {

		const geometry = new SphereGeometry( 1, 16, 12 );
		geometry.setAttribute( 'uv1', geometry.attributes.uv.clone() );

		// use a different offset per attribute so mixing them up fails
		const { position, normal, uv, uv1 } = geometry.attributes;
		geometry.morphAttributes.position = [ createMorphAttribute( position, 0.1 ) ];
		geometry.morphAttributes.normal = [ createMorphAttribute( normal, 0.2 ) ];
		geometry.morphAttributes.uv = [ createMorphAttribute( uv, 0.3 ) ];
		geometry.morphAttributes.uv1 = [ createMorphAttribute( uv1, 0.4 ) ];

		const mesh = new Mesh( geometry, new MeshBasicMaterial() );
		mesh.morphTargetInfluences[ 0 ] = 0.5;

		const bvh = new SkinnedMeshBVH( mesh, options );
		const raycaster = new Raycaster();
		let hitCount = 0;
		for ( let i = 0; i < 100; i ++ ) {

			const { origin, direction } = raycaster.ray;
			origin.setFromSphericalCoords( 3, Math.PI * ( i + 0.5 ) / 100, i );
			direction.copy( origin ).negate().normalize();

			const ogHits = raycaster.intersectObject( mesh );
			const bvhHits = bvh.raycastObject3D( mesh, raycaster ).sort( ( a, b ) => a.distance - b.distance );
			expect( bvhHits ).toEqual( ogHits );
			hitCount += ogHits.length;

		}

		expect( hitCount ).toBeGreaterThan( 0 );

	} );

} );

function createMorphAttribute( attribute, scale ) {

	const array = attribute.array.map( ( v, i ) => v + scale * Math.sin( i ) );
	return new BufferAttribute( array, attribute.itemSize );

}

function loadModel() {

	return new Promise( ( resolve, reject ) => {

		const data = fs.readFileSync( glbPath );
		const loader = new GLTFLoader();
		loader.parse( data.buffer, '', resolve, reject );

	} );

}

function runSuiteWithOptions( options ) {

	const transformSeed = Math.floor( Math.random() * 1e10 );
	describe( `Transform Seed : ${ transformSeed }`, () => {

		let meshes, bvhs, raycaster;

		beforeAll( async () => {

			setSeed( transformSeed );

			const gltf = await loadModel();

			// Replace materials so texture loading failures don't matter
			gltf.scene.traverse( child => {

				if ( child.isMesh ) {

					child.material = new MeshBasicMaterial( { side: child.material.side } );

				}

			} );

			// Advance animation 1 ("Run") to an interesting frame
			const mixer = new AnimationMixer( gltf.scene );
			const action = mixer.clipAction( gltf.animations[ 1 ] );
			action.play();
			mixer.update( 0.5 );
			gltf.scene.updateMatrixWorld( true );

			// Collect all skinned meshes and build a BVH for each
			meshes = [];
			bvhs = [];

			gltf.scene.traverse( child => {

				if ( child.isSkinnedMesh ) {

					const bvh = new SkinnedMeshBVH( child, options );
					child.boundsTree = bvh;
					meshes.push( child );
					bvhs.push( bvh );

				}

			} );

			raycaster = new Raycaster();

		} );

		for ( let i = 0; i < 100; i ++ ) {

			const raySeed = Math.floor( Math.random() * 1e10 );
			it( `Cast ${ i } Seed : ${ raySeed }`, () => {

				setSeed( raySeed );
				random();

				raycaster.ray.origin.randomDirection().multiplyScalar( 2 );
				raycaster.ray.direction.copy( raycaster.ray.origin ).multiplyScalar( - 1 ).normalize();

				meshes.forEach( ( mesh, m ) => mesh.boundsTree = bvhs[ m ] );
				raycaster.firstHitOnly = false;
				const bvhHits = raycaster.intersectObjects( meshes );

				meshes.forEach( ( mesh, m ) => mesh.boundsTree = bvhs[ m ] );
				raycaster.firstHitOnly = true;
				const firstHit = raycaster.intersectObjects( meshes );

				meshes.forEach( mesh => mesh.boundsTree = null );
				raycaster.firstHitOnly = false;
				const ogHits = raycaster.intersectObjects( meshes );

				bvhs.forEach( bvh => expect( validateBounds( bvh ) ).toBeTruthy() );
				expect( ogHits ).toEqual( bvhHits );
				expect( ogHits[ 0 ] ).toEqual( firstHit[ 0 ] );

			} );

		}

	} );

}

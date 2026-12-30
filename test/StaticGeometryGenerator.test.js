import { Bone, BoxGeometry, BufferAttribute, Group, Mesh, Skeleton, SkinnedMesh, SphereGeometry, Vector3 } from 'three';
import { StaticGeometryGenerator } from 'three-mesh-bvh';

describe( 'StaticGeometryGenerator', () => {

	describe( 'recursive', () => {

		let parent, child, grandchild;
		beforeEach( () => {

			// the grandchild is nested in a group so it isn't a direct child of a mesh
			parent = new Mesh( new BoxGeometry() );
			child = new Mesh( new SphereGeometry() );
			grandchild = new Mesh( new BoxGeometry() );

			const group = new Group();
			group.add( grandchild );
			child.add( group );
			parent.add( child );
			parent.updateMatrixWorld( true );

		} );

		it( 'should include the child meshes by default.', () => {

			expect( new StaticGeometryGenerator( parent ).meshes ).toEqual( [ parent, child, grandchild ] );
			expect( new StaticGeometryGenerator( parent, {} ).meshes ).toEqual( [ parent, child, grandchild ] );
			expect( new StaticGeometryGenerator( parent, { recursive: true } ).meshes ).toEqual( [ parent, child, grandchild ] );

		} );

		it( 'should only include the provided meshes when false.', () => {

			expect( new StaticGeometryGenerator( parent, { recursive: false } ).meshes ).toEqual( [ parent ] );
			expect( new StaticGeometryGenerator( [ parent, grandchild ], { recursive: false } ).meshes ).toEqual( [ parent, grandchild ] );

		} );

		it( 'should skip hidden meshes and objects that are not meshes when false.', () => {

			parent.visible = false;
			expect( new StaticGeometryGenerator( [ parent, child, new Group() ], { recursive: false } ).meshes ).toEqual( [ child ] );

		} );

		it( 'should bake a posed SkinnedMesh without the meshes attached to it.', () => {

			// every vertex is weighted to a single bone
			const geometry = new BoxGeometry();
			const count = geometry.attributes.position.count;
			const skinWeight = new Float32Array( count * 4 ).map( ( v, i ) => i % 4 === 0 ? 1 : 0 );
			geometry.setAttribute( 'skinIndex', new BufferAttribute( new Uint16Array( count * 4 ), 4 ) );
			geometry.setAttribute( 'skinWeight', new BufferAttribute( skinWeight, 4 ) );

			// attach a mesh to the bone and another to the skinned mesh
			const bone = new Bone();
			const skinnedMesh = new SkinnedMesh( geometry );
			skinnedMesh.add( bone, new Mesh( new SphereGeometry() ) );
			skinnedMesh.bind( new Skeleton( [ bone ] ) );
			bone.add( new Mesh( new SphereGeometry() ) );

			skinnedMesh.position.set( 1, 2, 3 );
			bone.position.set( 0, 5, 0 );
			bone.rotation.set( 0, 0, 1 );
			skinnedMesh.updateMatrixWorld( true );

			const generator = new StaticGeometryGenerator( skinnedMesh, { recursive: false } );
			const { position } = generator.generate().attributes;
			expect( position.count ).toBe( count );

			const expected = new Vector3();
			const actual = new Vector3();
			for ( let i = 0; i < count; i ++ ) {

				skinnedMesh.getVertexPosition( i, expected ).applyMatrix4( skinnedMesh.matrixWorld );
				actual.fromBufferAttribute( position, i );
				expect( actual.distanceTo( expected ) ).toBeLessThan( 1e-5 );

			}

		} );

	} );

} );

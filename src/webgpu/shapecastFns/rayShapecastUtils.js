import { StructTypeNode } from 'three/webgpu';
import { wgslTagCode, wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { bvhNodeStruct } from '../tsl/structs.js';

// A ray with what the traversal needs of it derived once per ray and object rather than per node.
// "invDirection" is clamped to +-1e18, which is what it is on an axis the ray is parallel to, so the
// test against the bounds of a node needs no case for such an axis: the distances to both sides of
// its slab are huge and of the same sign where the origin is outside the slab, which misses, and of
// opposite signs where it is inside, which limits nothing. A ray parallel to an axis that starts
// within about 1e-5 of a quantization step of the bounds of a child can miss that child, as the
// distances no longer resolve which side of the step the origin is on. "maxDist" is the largest
// float for an unbounded ray and "distScale" converts a distance along the ray to world space.
export const traversalRayStruct = new StructTypeNode( {
	origin: 'vec3f',
	direction: 'vec3f',
	maxDist: 'float',
	invDirection: 'vec3f',
	distScale: 'float',
}, 'BVHTraversalRay' );

export const toTraversalRay = wgslTagFn/* wgsl */`
	fn bvh_toTraversalRay( origin: vec3f, direction: vec3f, maxDist: f32, distScale: f32 ) -> ${ traversalRayStruct } {

		const MAX_INV = 1e18;
		let parallel = direction == vec3f( 0.0 );

		var ray: ${ traversalRayStruct };
		ray.origin = origin;
		ray.direction = direction;
		ray.maxDist = maxDist;
		ray.invDirection = clamp( select( 1.0 / select( direction, vec3f( 1.0 ), parallel ), vec3f( MAX_INV ), parallel ), vec3f( - MAX_INV ), vec3f( MAX_INV ) );
		ray.distScale = distScale;
		return ray;

	}
`;

// Returns the distance along the ray to the bounds of each child of a node, or -1 where the ray
// misses them. The ray is tested against the quantized bounds without unpacking them to floats first.
export const rayNodeDistance = wgslTagFn/* wgsl */`
	fn bvh_rayNodeDistance( ray: ${ traversalRayStruct }, node: ${ bvhNodeStruct } ) -> vec4f {

		const FLT_MAX = 3.402823e38;
		const SHIFTS = vec4u( 0u, 8u, 16u, 24u );

		// the distance to a quantized plane "q" on an axis is "q * rate + offset"
		let exponents = ( vec3u( node.exponents ) >> vec3u( 0u, 8u, 16u ) ) & vec3u( 0xffu );
		let scale = bitcast<vec3f>( exponents << vec3u( 23u ) );
		let rate = scale * ray.invDirection;
		let offset = ( node.origin - ray.origin ) * ray.invDirection;

		// The ray enters through the side facing it. An unused child has its minimum above its
		// maximum and so is exited before it is entered.
		let isNegative = ray.invDirection < vec3f( 0.0 );
		let near = select( vec3u( node.bounds[ 0 ], node.bounds[ 1 ], node.bounds[ 2 ] ), vec3u( node.bounds[ 3 ], node.bounds[ 4 ], node.bounds[ 5 ] ), isNegative );
		let far = select( vec3u( node.bounds[ 3 ], node.bounds[ 4 ], node.bounds[ 5 ] ), vec3u( node.bounds[ 0 ], node.bounds[ 1 ], node.bounds[ 2 ] ), isNegative );
		let t0x = vec4f( ( vec4u( near.x ) >> SHIFTS ) & vec4u( 0xffu ) ) * rate.x + offset.x;
		let t1x = vec4f( ( vec4u( far.x ) >> SHIFTS ) & vec4u( 0xffu ) ) * rate.x + offset.x;
		let t0y = vec4f( ( vec4u( near.y ) >> SHIFTS ) & vec4u( 0xffu ) ) * rate.y + offset.y;
		let t1y = vec4f( ( vec4u( far.y ) >> SHIFTS ) & vec4u( 0xffu ) ) * rate.y + offset.y;
		let t0z = vec4f( ( vec4u( near.z ) >> SHIFTS ) & vec4u( 0xffu ) ) * rate.z + offset.z;
		let t1z = vec4f( ( vec4u( far.z ) >> SHIFTS ) & vec4u( 0xffu ) ) * rate.z + offset.z;
		let t0 = max( max( max( t0x, t0y ), t0z ), vec4f( 0.0 ) );
		let t1 = min( min( min( t1x, t1y ), t1z ), vec4f( FLT_MAX ) );

		return select( t0, vec4f( - 1.0 ), t1 < t0 );

	}
`;

// The ray / triangle test, shared as source rather than as a function so that nothing is called per
// triangle where it is written into a loop over triangles. "rayTriangleTest" declares the determinant
// "det", the barycoords "u" and "v" of the second and third vertex and the distance "t" along the ray
// from the "edge1", "edge2" and "a" in scope, as "fns.getTriangle" returns them, and the ray origin
// and direction of the given names. "RAY_TRIANGLE_HIT" is the condition that the ray hits the
// triangle, at any distance along it.
const DET_EPSILON = 1e-15;
export const RAY_TRIANGLE_HIT = `abs( det ) >= ${ DET_EPSILON } && u >= 0.0 && v >= 0.0 && u + v <= 1.0`;
export const rayTriangleTest = ( origin, direction ) => wgslTagCode/* wgsl */`
	let n = cross( edge1, edge2 );
	let det = - dot( ${ direction }, n );
	let invdet = 1.0 / det;
	let AO = ${ origin } - a;
	let DAO = cross( AO, ${ direction } );
	let u = dot( edge2, DAO ) * invdet;
	let v = - dot( edge1, DAO ) * invdet;
	let t = dot( AO, n ) * invdet;
`;

// Returns the distance along the ray to a triangle in x, the barycoords of its second and third
// vertex in yz and the determinant in w, which is positive for a front face and 0 where the ray
// misses the triangle or is parallel to it. A hit behind the ray origin has a negative distance.
// The triangle is its first vertex and the edges from it to the second and third, as "fns.getTriangle"
// returns them.
export const rayTriangleDistance = wgslTagFn/* wgsl */`
	fn bvh_rayTriangleDistance( origin: vec3f, direction: vec3f, edge1: vec3f, edge2: vec3f, a: vec3f ) -> vec4f {

		// one test rejects every miss, as a branch per case costs more than the work it skips
		${ rayTriangleTest( 'origin', 'direction' ) }
		if ( ! ( ${ RAY_TRIANGLE_HIT } ) ) {

			return vec4f( 0.0 );

		}

		return vec4f( t, u, v, det );

	}
`;

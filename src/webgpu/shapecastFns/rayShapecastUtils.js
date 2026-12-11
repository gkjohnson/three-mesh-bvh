import { StructTypeNode } from 'three/webgpu';
import { wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { bvhNodeStruct } from '../tsl/structs.js';

export const FLT_MAX = 3.402823e38;

// The shape the ray queries traverse with: a ray in the space of the BVH being traversed, with the
// values every node test needs of it. "invDirection" is 0 on the axes the ray is parallel to,
// "maxDist" is the largest float for an unbounded ray and "distScale" converts a distance along the
// ray to world space.
export const traversalRayStruct = new StructTypeNode( {
	origin: 'vec3f',
	direction: 'vec3f',
	maxDist: 'float',
	invDirection: 'vec3f',
	distScale: 'float',
}, 'BVHTraversalRay' );

export const toTraversalRay = wgslTagFn/* wgsl */`
	fn bvh_toTraversalRay( origin: vec3f, direction: vec3f, maxDist: f32, distScale: f32 ) -> ${ traversalRayStruct } {

		// A component this much smaller than the largest moves the ray by less than f32 precision,
		// and dividing by it can overflow to infinity and NaN distances, so it is parallel.
		let absDirection = abs( direction );
		let parallel = absDirection <= vec3f( 1e-20 * max( max( absDirection.x, absDirection.y ), absDirection.z ) );

		var ray: ${ traversalRayStruct };
		ray.origin = origin;
		ray.direction = direction;
		// a "maxDist" of 0 or less is an unbounded ray
		ray.maxDist = select( ${ FLT_MAX }, maxDist, maxDist > 0.0 );
		ray.invDirection = select( 1.0 / select( direction, vec3f( 1.0 ), parallel ), vec3f( 0.0 ), parallel );
		ray.distScale = distScale;
		return ray;

	}
`;

// Returns the distance along the ray to the bounds of each child of a node, or -1 where the ray
// misses them. The ray is tested against the quantized bounds without unpacking them to floats first.
export const rayNodeDistance = wgslTagFn/* wgsl */`
	fn bvh_rayNodeDistance( ray: ${ traversalRayStruct }, node: ${ bvhNodeStruct } ) -> vec4f {

		const SHIFTS = vec4u( 0u, 8u, 16u, 24u );

		// the distance to a quantized plane "q" on an axis is "q * rate + offset"
		let exponents = ( vec3u( node.exponents ) >> vec3u( 0u, 8u, 16u ) ) & vec3u( 0xffu );
		let scale = bitcast<vec3f>( exponents << vec3u( 23u ) );
		let rate = scale * ray.invDirection;
		let offset = ( node.origin - ray.origin ) * ray.invDirection;

		// An unused child has its minimum above its maximum. It is rejected here since its planes
		// can be at the same distance where the node is small for the precision of that distance.
		let unused = ( ( vec4u( node.bounds[ 0 ] ) >> SHIFTS ) & vec4u( 0xffu ) ) > ( ( vec4u( node.bounds[ 3 ] ) >> SHIFTS ) & vec4u( 0xffu ) );

		var t0 = vec4f( 0.0 );
		var t1 = vec4f( ${ FLT_MAX } );
		for ( var i = 0; i < 3; i ++ ) {

			if ( ray.invDirection[ i ] == 0.0 ) {

				// Avoid 0 * infinity: a parallel axis never limits the slab interval and misses
				// the bounds the ray origin is outside of.
				let quantizedMin = vec4f( ( vec4u( node.bounds[ i ] ) >> SHIFTS ) & vec4u( 0xffu ) );
				let quantizedMax = vec4f( ( vec4u( node.bounds[ i + 3 ] ) >> SHIFTS ) & vec4u( 0xffu ) );
				let origin = vec4f( ( ray.origin[ i ] - node.origin[ i ] ) / scale[ i ] );
				t0 = select( t0, vec4f( ${ FLT_MAX } ), ( origin < quantizedMin ) | ( origin > quantizedMax ) );

			} else {

				// the ray enters through the side facing it
				let isNegative = ray.invDirection[ i ] < 0.0;
				let near = select( node.bounds[ i ], node.bounds[ i + 3 ], isNegative );
				let far = select( node.bounds[ i + 3 ], node.bounds[ i ], isNegative );
				t0 = max( t0, vec4f( ( vec4u( near ) >> SHIFTS ) & vec4u( 0xffu ) ) * rate[ i ] + offset[ i ] );
				t1 = min( t1, vec4f( ( vec4u( far ) >> SHIFTS ) & vec4u( 0xffu ) ) * rate[ i ] + offset[ i ] );

			}

		}

		return select( t0, vec4f( - 1.0 ), ( t1 < t0 ) | unused );

	}
`;

// Returns the distance along the ray to a triangle in x, the barycoords of "b" and "c" in yz and
// the determinant in w, which is positive for a front face and 0 where the ray misses the triangle
// or is parallel to it. A hit behind the ray origin has a negative distance.
export const rayTriangleDistance = wgslTagFn/* wgsl */`
	fn bvh_rayTriangleDistance( origin: vec3f, direction: vec3f, a: vec3f, b: vec3f, c: vec3f ) -> vec4f {

		const DET_EPSILON = 1e-15;

		let edge1 = b - a;
		let edge2 = c - a;
		let n = cross( edge1, edge2 );
		let det = - dot( direction, n );
		if ( abs( det ) < DET_EPSILON ) {

			return vec4f( 0.0 );

		}

		let invdet = 1.0 / det;
		let AO = origin - a;
		let DAO = cross( AO, direction );
		let u = dot( edge2, DAO ) * invdet;
		let v = - dot( edge1, DAO ) * invdet;
		if ( u < 0.0 || u > 1.0 || v < 0.0 || u + v > 1.0 ) {

			return vec4f( 0.0 );

		}

		return vec4f( dot( AO, n ) * invdet, u, v, det );

	}
`;

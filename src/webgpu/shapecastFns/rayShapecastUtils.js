import { wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { rayStruct, bvhNodeStruct } from '../tsl/structs.js';

export const FLT_MAX = 3.402823e38;

// Returns the distance along the ray to the bounds of each child of a node, or -1 where the ray
// misses them. The ray is tested against the quantized bounds without unpacking them to floats first.
export const rayNodeDistance = wgslTagFn/* wgsl */`
	fn bvh_rayNodeDistance( ray: ${ rayStruct }, node: ${ bvhNodeStruct } ) -> vec4f {

		const SHIFTS = vec4u( 0u, 8u, 16u, 24u );

		// the distance to a quantized plane "q" on an axis is "q * rate + offset"
		let exponents = ( vec3u( node.exponents ) >> vec3u( 0u, 8u, 16u ) ) & vec3u( 0xffu );
		let scale = bitcast<vec3f>( exponents << vec3u( 23u ) );
		// A component this much smaller than the largest moves the ray by less than f32 precision,
		// and dividing the step by it can overflow to infinity and NaN distances, so it is parallel.
		let absDirection = abs( ray.direction );
		let parallel = absDirection <= vec3f( 1e-20 * max( max( absDirection.x, absDirection.y ), absDirection.z ) );
		let invDir = 1.0 / select( ray.direction, vec3f( 1.0 ), parallel );
		let rate = scale * invDir;
		let offset = ( node.origin - ray.origin ) * invDir;

		// An unused child has its minimum above its maximum. It is rejected here since its planes
		// can be at the same distance where the node is small for the precision of that distance.
		let unused = ( ( vec4u( node.bounds[ 0 ] ) >> SHIFTS ) & vec4u( 0xffu ) ) > ( ( vec4u( node.bounds[ 3 ] ) >> SHIFTS ) & vec4u( 0xffu ) );

		var t0 = vec4f( 0.0 );
		var t1 = vec4f( ${ FLT_MAX } );
		for ( var i = 0; i < 3; i ++ ) {

			let quantizedMin = vec4f( ( vec4u( node.bounds[ i ] ) >> SHIFTS ) & vec4u( 0xffu ) );
			let quantizedMax = vec4f( ( vec4u( node.bounds[ i + 3 ] ) >> SHIFTS ) & vec4u( 0xffu ) );
			if ( parallel[ i ] ) {

				// Avoid 0 * infinity: a parallel axis never limits the slab interval and misses
				// the bounds the ray origin is outside of.
				let origin = vec4f( ( ray.origin[ i ] - node.origin[ i ] ) / scale[ i ] );
				t0 = select( t0, vec4f( ${ FLT_MAX } ), ( origin < quantizedMin ) | ( origin > quantizedMax ) );

			} else {

				// the ray enters through the side facing it
				let isNegative = ray.direction[ i ] < 0.0;
				t0 = max( t0, select( quantizedMin, quantizedMax, isNegative ) * rate[ i ] + offset[ i ] );
				t1 = min( t1, select( quantizedMax, quantizedMin, isNegative ) * rate[ i ] + offset[ i ] );

			}

		}

		return select( t0, vec4f( - 1.0 ), ( t1 < t0 ) | unused );

	}
`;

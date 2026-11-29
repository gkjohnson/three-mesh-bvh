import { wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { rayStruct, bvhNodeStruct } from '../tsl/structs.js';

// returns the distance along the ray to the bounds of each child of the node, or -1 where the ray misses them
export const rayNodeDistance = wgslTagFn/* wgsl */`
	fn bvh_rayNodeDistance( ray: ${ rayStruct }, node: ${ bvhNodeStruct } ) -> vec4f {

		// Avoid 0 * infinity for rays parallel to a slab and on its boundary.
		const FLT_MAX = 3.402823e38;
		let parallel = ray.direction == vec3f( 0.0 );
		let invDir = 1.0 / select( ray.direction, vec3f( 1.0 ), parallel );

		var t0 = vec4f( 0.0 );
		var t1 = vec4f( FLT_MAX );
		var miss = vec4<bool>( false );
		for ( var i = 0; i < 3; i ++ ) {

			let origin = vec4f( ray.origin[ i ] );
			let boundsMin = node.boundsMin[ i ];
			let boundsMax = node.boundsMax[ i ];
			let tMinPlane = ( boundsMin - origin ) * invDir[ i ];
			let tMaxPlane = ( boundsMax - origin ) * invDir[ i ];

			// parallel axes never limit the slab interval
			let isParallel = vec4<bool>( parallel[ i ] );
			miss = miss | ( isParallel & ( ( origin < boundsMin ) | ( origin > boundsMax ) ) );
			t0 = max( t0, select( min( tMinPlane, tMaxPlane ), vec4f( - FLT_MAX ), isParallel ) );
			t1 = min( t1, select( max( tMinPlane, tMaxPlane ), vec4f( FLT_MAX ), isParallel ) );

		}

		return select( t0, vec4f( - 1.0 ), miss | ( t1 < t0 ) );

	}
`;

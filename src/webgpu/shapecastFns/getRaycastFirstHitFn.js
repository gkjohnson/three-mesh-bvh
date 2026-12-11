/** @import { BVHComputeData } from '../BVHComputeData.js' */
import { float, uint, vec3 } from 'three/tsl';
import { wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { rayStruct, rayIntersectionResultStruct, bvhNodeStruct } from '../tsl/structs.js';
import { rayNodeDistance, rayTriangleTest, RAY_TRIANGLE_HIT, toTraversalRay, traversalRayStruct } from './rayShapecastUtils.js';
import { readTriangle } from './getVertexFn.js';

/**
 * Builds the `raycastFirstHit` shapecast function: traverses the BVH front to back and returns the
 * closest ray / triangle intersection.
 *
 * @private
 * @param {BVHComputeData} bvhData
 * @returns {Function} TSL function node for the TLAS traversal.
 */
export function getRaycastFirstHitFn( bvhData ) {

	// these are proxy nodes, so they can be referenced before the storage buffers exist
	const { objects } = bvhData.storage;
	const { getTriangle, getTriangleIndices } = bvhData.fns;

	// The distance to the end of the ray or the closest hit so far, and that hit as the barycoords
	// of its second and third vertex, the determinant, its triangle and its object. A hit writes
	// these alone and the result is derived from them once the traversal is complete: the rays of a
	// group reach their hits and leave their objects at different steps, so what is done there is
	// done once per ray rather than once per group.
	const closest = float().toVar( 'bvh_closestDist' );
	const closestHit = vec3().toVar( 'bvh_closestHit' );
	const closestTriangle = uint().toVar( 'bvh_closestTriangle' );
	const closestObject = uint().toVar( 'bvh_closestObject' );

	const traversal = bvhData.getShapecastFn( {
		name: 'bvh_RaycastFirstHitTraversal',
		shapeStruct: traversalRayStruct,
		resultStruct: rayIntersectionResultStruct,

		nodeDistanceFn: wgslTagFn/* wgsl */`
			fn rayNodeDistanceFirstHit( ray: ${ traversalRayStruct }, node: ${ bvhNodeStruct }, result: ptr<function, ${ rayIntersectionResultStruct }> ) -> vec4f {

				// skip the bounds beyond the end of the ray or the closest hit so far
				let limit = ${ closest };
				let dist = ${ rayNodeDistance }( ray, node ) * ray.distScale;
				return select( dist, vec4f( - 1.0 ), dist >= vec4f( limit ) );

			}
		`,
		intersectRangeFn: wgslTagFn/* wgsl */`
			fn intersectRange( ray: ${ traversalRayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ rayIntersectionResultStruct }> ) -> bool {

				var didHit = false;
				for ( var triIndex = offset; triIndex < offset + count; triIndex = triIndex + 1u ) {

					${ readTriangle( bvhData ) }
					${ rayTriangleTest( 'ray.origin', 'ray.direction' ) }
					let dist = t * ray.distScale;
					if ( ${ RAY_TRIANGLE_HIT } && t >= 0.0 && dist < ${ closest } ) {

						${ closest } = dist;
						${ closestHit } = vec3f( u, v, det );
						${ closestTriangle } = triIndex;
						didHit = true;

					}

				}

				return didHit;

			}
		`,
		transformShapeFn: wgslTagFn/* wgsl */`
			fn transformRay( ray: ptr<function, ${ traversalRayStruct }>, objectIndex: u32 ) -> bool {

				let toLocal = ${ objects }[ objectIndex ].inverseMatrixWorld;
				let origin = ( toLocal * vec4f( ray.origin, 1.0 ) ).xyz;
				let direction = ( toLocal * vec4f( ray.direction, 0.0 ) ).xyz;
				let len = length( direction );
				*ray = ${ toTraversalRay }( origin, direction / len, ray.maxDist, 1.0 / len );
				return true;

			}
		`,
		transformResultFn: wgslTagFn/* wgsl */`
			fn transformResult( hit: ptr<function, ${ rayIntersectionResultStruct }>, objectIndex: u32 ) -> void {

				${ closestObject } = objectIndex;

			}
		`,
	} );

	const fn = wgslTagFn/* wgsl */`
		fn bvh_RaycastFirstHit( ray: ${ rayStruct }, result: ptr<function, ${ rayIntersectionResultStruct }> ) -> bool {

			let traversalRay = ${ toTraversalRay }( ray.origin, ray.direction, ray.maxDist, 1.0 );
			${ closest } = select( traversalRay.maxDist, min( traversalRay.maxDist, result.dist ), result.didHit );
			if ( ! ${ traversal }( traversalRay, result ) ) {

				return false;

			}

			// derive the result from the closest hit, once the traversal is complete
			let objectIndex = ${ closestObject };
			let object = ${ objects }[ objectIndex ];
			let triIndex = ${ closestTriangle };
			let uvd = ${ closestHit };
			let tri = ${ getTriangle }( triIndex, object.indexOffset, object.attributesOffset );
			result.didHit = true;
			result.dist = ${ closest };
			result.side = sign( uvd.z );
			result.barycoord = vec3f( 1.0 - uvd.x - uvd.y, uvd.x, uvd.y );
			result.normal = normalize( ( transpose( object.inverseMatrixWorld ) * vec4f( result.side * cross( tri[ 0 ], tri[ 1 ] ), 0.0 ) ).xyz );
			result.indices = vec4u( ${ getTriangleIndices }( triIndex, object.indexOffset ), triIndex );
			result.objectIndex = objectIndex;
			return true;

		}
	`;

	fn.outputType = rayIntersectionResultStruct;
	fn.functionName = 'bvh_RaycastFirstHit';
	return fn;

}

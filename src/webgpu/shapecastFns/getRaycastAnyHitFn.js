/** @import { BVHComputeData } from '../BVHComputeData.js' */
import { wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { rayStruct, bvhNodeStruct } from '../tsl/structs.js';
import { intersectRayTriangle } from '../tsl/fns.js';
import { NOT_INTERSECTED, STOP_TRAVERSAL } from '../../core/Constants.js';
import { rayNodeDistance, toTraversalRay, traversalRayStruct } from './rayShapecastUtils.js';

/**
 * Builds the `raycastAnyHit` shapecast function: returns whether the ray hits any triangle, ending
 * the traversal at the first hit found.
 *
 * @private
 * @param {BVHComputeData} bvhData
 * @returns {Function} TSL function node for the TLAS traversal.
 */
export function getRaycastAnyHitFn( bvhData ) {

	// these are proxy nodes, so they can be referenced before the storage buffers exist
	const { objects } = bvhData.storage;
	const { getTriangleIndices, getVertexPosition } = bvhData.fns;

	const traversal = bvhData.getShapecastFn( {
		name: 'bvh_RaycastAnyHitTraversal',
		shapeStruct: traversalRayStruct,

		nodeDistanceFn: wgslTagFn/* wgsl */`
			fn rayNodeDistanceAnyHit( ray: ${ traversalRayStruct }, node: ${ bvhNodeStruct } ) -> vec4f {

				let dist = ${ rayNodeDistance }( ray, node ) * ray.distScale;
				return select( dist, vec4f( - 1.0 ), dist >= vec4f( ray.maxDist ) );

			}
		`,
		intersectRangeFn: wgslTagFn/* wgsl */`
			fn intersectRangeAnyHit( ray: ${ traversalRayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32 ) -> u32 {

				var triRay: ${ rayStruct };
				triRay.origin = ray.origin;
				triRay.direction = ray.direction;

				for ( var ti = offset; ti < offset + count; ti = ti + 1u ) {

					let indices = ${ getTriangleIndices }( ti, indexOffset );
					let a = ${ getVertexPosition }( indices.x, attributesOffset );
					let b = ${ getVertexPosition }( indices.y, attributesOffset );
					let c = ${ getVertexPosition }( indices.z, attributesOffset );

					let triResult = ${ intersectRayTriangle }( triRay, a, b, c, 0.0 );
					if ( triResult.didHit && triResult.dist * ray.distScale < ray.maxDist ) {

						return ${ STOP_TRAVERSAL }u;

					}

				}

				return ${ NOT_INTERSECTED }u;

			}
		`,
		transformShapeFn: wgslTagFn/* wgsl */`
			fn transformRayAnyHit( ray: ptr<function, ${ traversalRayStruct }>, objectIndex: u32 ) -> bool {

				let toLocal = ${ objects }[ objectIndex ].inverseMatrixWorld;
				let origin = ( toLocal * vec4f( ray.origin, 1.0 ) ).xyz;
				let direction = ( toLocal * vec4f( ray.direction, 0.0 ) ).xyz;
				let len = length( direction );
				*ray = ${ toTraversalRay }( origin, direction / len, ray.maxDist, 1.0 / len );
				return true;

			}
		`,
	} );

	const fn = wgslTagFn/* wgsl */`
		fn bvh_RaycastAnyHit( ray: ${ rayStruct } ) -> bool {

			let maxDist = select( 3.402823e38, ray.maxDist, ray.maxDist > 0.0 );
			return ${ traversal }( ${ toTraversalRay }( ray.origin, ray.direction, maxDist, 1.0 ) );

		}
	`;

	fn.functionName = 'bvh_RaycastAnyHit';
	return fn;

}

/** @import { BVHComputeData } from '../BVHComputeData.js' */
import { float } from 'three/tsl';
import { wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { rayStruct, rayIntersectionResultStruct, bvhNodeStruct } from '../tsl/structs.js';
import { intersectRayTriangle } from '../tsl/fns.js';
import { rayNodeDistance, FLT_MAX } from './rayShapecastUtils.js';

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
	const { getTriangleIndices, getVertexPosition } = bvhData.fns;

	const scratchRayScalar = float( 1.0 ).toVar( 'bvh_rayScalar' );

	return bvhData.getShapecastFn( {
		name: 'bvh_RaycastFirstHit',
		shapeStruct: rayStruct,
		resultStruct: rayIntersectionResultStruct,

		nodeDistanceFn: wgslTagFn/* wgsl */`
			fn rayNodeDistanceFirstHit( ray: ${ rayStruct }, node: ${ bvhNodeStruct }, result: ptr<function, ${ rayIntersectionResultStruct }> ) -> vec4f {

				// skip the bounds beyond the end of the ray or the closest hit so far
				var limit = select( ${ FLT_MAX }, ray.maxDist, ray.maxDist > 0.0 );
				if ( result.didHit ) {

					limit = min( limit, result.dist );

				}

				let dist = ${ rayNodeDistance }( ray, node ) * ${ scratchRayScalar };
				return select( dist, vec4f( - 1.0 ), dist >= vec4f( limit ) );

			}
		`,
		intersectRangeFn: wgslTagFn/* wgsl */`
			fn intersectRange( ray: ${ rayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ rayIntersectionResultStruct }> ) -> bool {

				var didHit = false;
				for ( var ti = offset; ti < offset + count; ti = ti + 1u ) {

					let indices = ${ getTriangleIndices }( ti, indexOffset );
					let a = ${ getVertexPosition }( indices.x, attributesOffset );
					let b = ${ getVertexPosition }( indices.y, attributesOffset );
					let c = ${ getVertexPosition }( indices.z, attributesOffset );

					var triResult = ${ intersectRayTriangle }( ray, a, b, c, 0.0 );
					triResult.dist *= ${ scratchRayScalar };
					if ( triResult.didHit && ( ray.maxDist <= 0.0 || triResult.dist < ray.maxDist ) && ( ! result.didHit || triResult.dist < result.dist ) ) {

						result.didHit = true;
						result.dist = triResult.dist;
						result.normal = triResult.normal;
						result.side = triResult.side;
						result.barycoord = triResult.barycoord;
						result.indices = vec4u( indices, ti );

						didHit = true;

					}

				}

				return didHit;

			}
		`,
		transformShapeFn: wgslTagFn/* wgsl */`
			fn transformRay( ray: ptr<function, ${ rayStruct }>, objectIndex: u32 ) -> bool {

				let toLocal = ${ objects }[ objectIndex ].inverseMatrixWorld;
				ray.origin = ( toLocal * vec4f( ray.origin, 1.0 ) ).xyz;
				ray.direction = ( toLocal * vec4f( ray.direction, 0.0 ) ).xyz;

				let len = length( ray.direction );
				ray.direction /= len;
				${ scratchRayScalar } = 1.0 / len;
				return true;

			}
		`,
		transformResultFn: wgslTagFn/* wgsl */`
			fn transformResult( hit: ptr<function, ${ rayIntersectionResultStruct }>, objectIndex: u32 ) -> void {

				let toLocal = ${ objects }[ objectIndex ].inverseMatrixWorld;
				hit.normal = normalize( ( transpose( toLocal ) * vec4f( hit.normal, 0.0 ) ).xyz );
				hit.objectIndex = objectIndex;

			}
		`,
		resetShapeFn: wgslTagFn/* wgsl */`
			fn resetRayScalar( objectIndex: u32 ) -> void {

				${ scratchRayScalar } = 1.0;

			}
		`,
	} );

}

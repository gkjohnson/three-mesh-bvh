/** @import { BVHComputeData } from '../BVHComputeData.js' */
import { float } from 'three/tsl';
import { wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { rayStruct, bvhNodeStruct } from '../tsl/structs.js';
import { intersectRayTriangle } from '../tsl/fns.js';
import { NOT_INTERSECTED, STOP_TRAVERSAL } from '../../core/Constants.js';
import { rayNodeDistance } from './rayShapecastUtils.js';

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

	const scratchRayScalar = float( 1.0 ).toVar( 'bvh_rayScalarAnyHit' );

	return bvhData.getShapecastFn( {
		name: 'bvh_RaycastAnyHit',
		shapeStruct: rayStruct,

		intersectsNodeFn: wgslTagFn/* wgsl */`
			fn rayIntersectsNodeAnyHit( ray: ${ rayStruct }, node: ${ bvhNodeStruct } ) -> u32 {

				let dist = ${ rayNodeDistance }( ray, node ) * ${ scratchRayScalar };
				let hit = ( dist >= vec4f( 0.0 ) ) & ( vec4<bool>( ray.maxDist <= 0.0 ) | ( dist < vec4f( ray.maxDist ) ) );
				return dot( vec4u( hit ), vec4u( 1u, 2u, 4u, 8u ) );

			}
		`,
		intersectRangeFn: wgslTagFn/* wgsl */`
			fn intersectRangeAnyHit( ray: ${ rayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32 ) -> u32 {

				for ( var ti = offset; ti < offset + count; ti = ti + 1u ) {

					let indices = ${ getTriangleIndices }( ti, indexOffset );
					let a = ${ getVertexPosition }( indices.x, attributesOffset );
					let b = ${ getVertexPosition }( indices.y, attributesOffset );
					let c = ${ getVertexPosition }( indices.z, attributesOffset );

					let triResult = ${ intersectRayTriangle }( ray, a, b, c, 0.0 );
					if ( triResult.didHit && ( ray.maxDist <= 0.0 || triResult.dist * ${ scratchRayScalar } < ray.maxDist ) ) {

						return ${ STOP_TRAVERSAL }u;

					}

				}

				return ${ NOT_INTERSECTED }u;

			}
		`,
		transformShapeFn: wgslTagFn/* wgsl */`
			fn transformRayAnyHit( ray: ptr<function, ${ rayStruct }>, objectIndex: u32 ) -> bool {

				let toLocal = ${ objects }[ objectIndex ].inverseMatrixWorld;
				ray.origin = ( toLocal * vec4f( ray.origin, 1.0 ) ).xyz;
				ray.direction = ( toLocal * vec4f( ray.direction, 0.0 ) ).xyz;

				let len = length( ray.direction );
				ray.direction /= len;
				${ scratchRayScalar } = 1.0 / len;
				return true;

			}
		`,
		resetShapeFn: wgslTagFn/* wgsl */`
			fn resetRayScalarAnyHit( objectIndex: u32 ) -> void {

				${ scratchRayScalar } = 1.0;

			}
		`,
	} );

}

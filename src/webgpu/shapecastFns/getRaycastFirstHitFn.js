/** @import { BVHComputeData } from '../BVHComputeData.js' */
import { wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { rayStruct, rayIntersectionResultStruct, bvhNodeStruct } from '../tsl/structs.js';
import { rayNodeDistance, rayTriangleDistance, toTraversalRay, traversalRayStruct } from './rayShapecastUtils.js';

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

	const traversal = bvhData.getShapecastFn( {
		name: 'bvh_RaycastFirstHitTraversal',
		shapeStruct: traversalRayStruct,
		resultStruct: rayIntersectionResultStruct,

		nodeDistanceFn: wgslTagFn/* wgsl */`
			fn rayNodeDistanceFirstHit( ray: ${ traversalRayStruct }, node: ${ bvhNodeStruct }, result: ptr<function, ${ rayIntersectionResultStruct }> ) -> vec4f {

				// skip the bounds beyond the end of the ray or the closest hit so far
				var limit = ray.maxDist;
				if ( result.didHit ) {

					limit = min( limit, result.dist );

				}

				let dist = ${ rayNodeDistance }( ray, node ) * ray.distScale;
				return select( dist, vec4f( - 1.0 ), dist >= vec4f( limit ) );

			}
		`,
		intersectRangeFn: wgslTagFn/* wgsl */`
			fn intersectRange( ray: ${ traversalRayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ rayIntersectionResultStruct }> ) -> bool {

				// the closest hit so far, so only the triangles that are nearer are recorded
				var limit = ray.maxDist;
				if ( result.didHit ) {

					limit = min( limit, result.dist );

				}

				var didHit = false;
				for ( var ti = offset; ti < offset + count; ti = ti + 1u ) {

					let indices = ${ getTriangleIndices }( ti, indexOffset );
					let a = ${ getVertexPosition }( indices.x, attributesOffset );
					let b = ${ getVertexPosition }( indices.y, attributesOffset );
					let c = ${ getVertexPosition }( indices.z, attributesOffset );

					// the normal is left to "transformResult", which runs once per object that is hit
					let hit = ${ rayTriangleDistance }( ray.origin, ray.direction, a, b, c );
					let dist = hit.x * ray.distScale;
					if ( hit.w != 0.0 && hit.x >= 0.0 && dist < limit ) {

						limit = dist;
						result.didHit = true;
						result.dist = dist;
						result.side = sign( hit.w );
						result.barycoord = vec3f( 1.0 - hit.y - hit.z, hit.y, hit.z );
						result.indices = vec4u( indices, ti );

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

				let object = ${ objects }[ objectIndex ];
				let a = ${ getVertexPosition }( hit.indices.x, object.attributesOffset );
				let b = ${ getVertexPosition }( hit.indices.y, object.attributesOffset );
				let c = ${ getVertexPosition }( hit.indices.z, object.attributesOffset );
				let normal = hit.side * cross( b - a, c - a );
				hit.normal = normalize( ( transpose( object.inverseMatrixWorld ) * vec4f( normal, 0.0 ) ).xyz );
				hit.objectIndex = objectIndex;

			}
		`,
	} );

	const fn = wgslTagFn/* wgsl */`
		fn bvh_RaycastFirstHit( ray: ${ rayStruct }, result: ptr<function, ${ rayIntersectionResultStruct }> ) -> bool {

			let maxDist = select( 3.402823e38, ray.maxDist, ray.maxDist > 0.0 );
			return ${ traversal }( ${ toTraversalRay }( ray.origin, ray.direction, maxDist, 1.0 ), result );

		}
	`;

	fn.outputType = rayIntersectionResultStruct;
	fn.functionName = 'bvh_RaycastFirstHit';
	return fn;

}

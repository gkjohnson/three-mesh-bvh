/** @import { BVHComputeData } from '../BVHComputeData.js' */
import { wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { rayStruct, bvhNodeStruct } from '../tsl/structs.js';
import { NOT_INTERSECTED, STOP_TRAVERSAL } from '../../core/Constants.js';
import { rayNodeDistance, rayTriangleDistance, toTraversalRay, traversalRayStruct } from './rayShapecastUtils.js';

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
	const { getTriangle } = bvhData.fns;

	const traversal = bvhData.getShapecastFn( {
		name: 'bvh_RaycastAnyHitTraversal',
		shapeStruct: traversalRayStruct,

		nodeDistanceFn: wgslTagFn/* wgsl */`
			fn rayNodeDistanceAnyHit( ray: ${ traversalRayStruct }, node: ${ bvhNodeStruct } ) -> vec4f {

				let dist = ${ rayNodeDistance }( ray, node ) * ray.distScale;
				return select( dist, vec4f( - 1.0 ), dist >= vec4f( ray.maxDist ) );

			}
		`,
		// the triangles of the inline records are tested with nothing called per triangle
		intersectRangeFn: bvhData.inlineTriangles ? wgslTagFn/* wgsl */`
			fn intersectRangeAnyHit( ray: ${ traversalRayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32 ) -> u32 {

				for ( var ti = offset; ti < offset + count; ti = ti + 1u ) {

					let base = indexOffset + ti * 3u;
					let edge1 = bitcast<vec3f>( ${ bvhData.storage.triangles }[ base ].xyz );
					let edge2 = bitcast<vec3f>( ${ bvhData.storage.triangles }[ base + 1u ].xyz );
					let a = bitcast<vec3f>( ${ bvhData.storage.triangles }[ base + 2u ].xyz );
					let n = cross( edge1, edge2 );
					let det = - dot( ray.direction, n );
					let invdet = 1.0 / det;
					let AO = ray.origin - a;
					let DAO = cross( AO, ray.direction );
					let u = dot( edge2, DAO ) * invdet;
					let v = - dot( edge1, DAO ) * invdet;
					let t = dot( AO, n ) * invdet;
					if ( abs( det ) >= 1e-15 && u >= 0.0 && v >= 0.0 && u + v <= 1.0 && t >= 0.0 && t * ray.distScale < ray.maxDist ) {

						return ${ STOP_TRAVERSAL }u;

					}

				}

				return ${ NOT_INTERSECTED }u;

			}
		` : wgslTagFn/* wgsl */`
			fn intersectRangeAnyHit( ray: ${ traversalRayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32 ) -> u32 {

				for ( var ti = offset; ti < offset + count; ti = ti + 1u ) {

					let tri = ${ getTriangle }( ti, indexOffset, attributesOffset );
					let hit = ${ rayTriangleDistance }( ray.origin, ray.direction, tri[ 0 ], tri[ 1 ], tri[ 2 ] );
					if ( hit.w != 0.0 && hit.x >= 0.0 && hit.x * ray.distScale < ray.maxDist ) {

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

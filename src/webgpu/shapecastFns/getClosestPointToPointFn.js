/** @import { BVHComputeData } from '../BVHComputeData.js' */
import { mat4 } from 'three/tsl';
import { wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { bvhNodeBoundsStruct, pointQueryResultStruct } from '../tsl/structs.js';
import { closestPointToTriangle } from '../tsl/fns.js';

/**
 * Builds the `closestPointToPoint` shapecast function: finds the closest point on any triangle in
 * the BVH to the given query point.
 *
 * @private
 * @param {BVHComputeData} bvhData
 * @returns {Function} TSL function node for the TLAS traversal.
 */
export function getClosestPointToPointFn( bvhData ) {

	// these are proxy nodes, so they can be referenced before the storage buffers exist
	const { objects } = bvhData.storage;
	const { getTriangleIndices, getVertexPosition } = bvhData.fns;

	const scratchToWorldMat = mat4().toVar( 'bvh_toWorldMat' );

	return bvhData.getShapecastFn( {
		name: 'bvh_ClosestPointToPoint',
		shapeStruct: 'vec3f',
		resultStruct: pointQueryResultStruct,

		boundsDistanceFn: wgslTagFn/* wgsl */`
			fn cppBoundsDistance( shape: vec3f, bounds: ${ bvhNodeBoundsStruct }, result: ptr<function, ${ pointQueryResultStruct }> ) -> f32 {

				let toWorld = ${ scratchToWorldMat };

				// transform to world space
				let bMin = vec3f( bounds.min[ 0 ], bounds.min[ 1 ], bounds.min[ 2 ] );
				let bMax = vec3f( bounds.max[ 0 ], bounds.max[ 1 ], bounds.max[ 2 ] );
				let center = ( bMin + bMax ) * 0.5;
				let halfExtent = ( bMax - bMin ) * 0.5;
				let worldCenter = ( toWorld * vec4f( center, 1.0 ) ).xyz;
				let worldHalfExtent =
					abs( toWorld[ 0 ].xyz ) * halfExtent.x +
				    abs( toWorld[ 1 ].xyz ) * halfExtent.y +
				    abs( toWorld[ 2 ].xyz ) * halfExtent.z;
				let worldMin = worldCenter - worldHalfExtent;
				let worldMax = worldCenter + worldHalfExtent;

				// skip the bounds farther than the closest point so far
				let d = shape - clamp( shape, worldMin, worldMax );
				let distanceSq = dot( d, d );
				return select( distanceSq, - 1.0, result.found && distanceSq >= result.distanceSq );

			}
		`,

		intersectRangeFn: wgslTagFn /* wgsl */`
			fn cppIntersectsRange( shape: vec3f, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ pointQueryResultStruct }> ) -> bool {

				var didHit = false;
				let toWorld = ${ scratchToWorldMat };

				for ( var i = offset; i < offset + count; i ++ ) {

					// transform the triangle to world space
					let indices = ${ getTriangleIndices }( i, indexOffset );
					let a = ( toWorld * vec4f( ${ getVertexPosition }( indices.x, attributesOffset ), 1.0 ) ).xyz;
					let b = ( toWorld * vec4f( ${ getVertexPosition }( indices.y, attributesOffset ), 1.0 ) ).xyz;
					let c = ( toWorld * vec4f( ${ getVertexPosition }( indices.z, attributesOffset ), 1.0 ) ).xyz;

					let barycoord = ${ closestPointToTriangle }( shape, a, b, c );
					let closestPoint = barycoord.x * a + barycoord.y * b + barycoord.z * c;
					let delta = shape - closestPoint;
					let distSq = dot( delta, delta );

					// copy the content over
					if ( ! result.found || distSq < result.distanceSq ) {

						let normal = normalize( cross( a - b, b - c ) );

						result.closestPoint = closestPoint;
						result.barycoord = barycoord;
						result.distanceSq = distSq;
						result.faceNormal = normal;
						result.side = sign( dot( normal, delta ) );
						result.faceIndices = vec4u( indices, i );
						result.found = true;
						didHit = true;

					}

				}

				return didHit;

			}
		`,

		resetShapeFn: wgslTagFn/* wgsl */`
				fn cppResetShape( objectIndex: u32 ) -> void {

					// node bounds are transformed by "toWorld" during the bounds tests. Only the
					// object-local BLAS bounds need the object's world matrix - the top-level bounds
					// are already in world space - so restore identity before top-level traversal resumes.
					${ scratchToWorldMat } = mat4x4f(
						1.0, 0.0, 0.0, 0.0,
						0.0, 1.0, 0.0, 0.0,
						0.0, 0.0, 1.0, 0.0,
						0.0, 0.0, 0.0, 1.0
					);

				}
			`,

		transformShapeFn: wgslTagFn/* wgsl */`
			fn cppTransformShape( shape: ptr<function, vec3f>, objectIndex: u32 ) -> bool {

				${ scratchToWorldMat } = ${ objects }[ objectIndex ].matrixWorld;
				return true;

			}
		`,

		transformResultFn: wgslTagFn/* wgsl */`
			fn cppTransformResult( result: ptr<function, ${ pointQueryResultStruct }>, objectIndex: u32 ) -> void {

				result.objectIndex = objectIndex;

			}
		`,
	} );

}

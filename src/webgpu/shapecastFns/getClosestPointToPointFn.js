/** @import { BVHComputeData } from '../BVHComputeData.js' */
import { float, mat4, uint, vec3 } from 'three/tsl';
import { wgslTagCode, wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { bvhNodeStruct, pointQueryResultStruct } from '../tsl/structs.js';
import { closestPointToTriangle } from '../tsl/fns.js';
import { FLT_MAX } from './rayShapecastUtils.js';
import { readTriangle } from './getVertexFn.js';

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
	const { getTriangleIndices } = bvhData.fns;

	// The matrix of the object being traversed and the point in world space, for the triangles. The
	// nodes of an object are tested in its local space, where the squared distance of a point to a box
	// in world space is at least its squared gaps to the box per axis weighted by "metric".
	const scratchToWorldMat = mat4().toVar( 'bvh_toWorldMat' );
	const worldPoint = vec3().toVar( 'bvh_cppPoint' );
	const metric = vec3().toVar( 'bvh_cppMetric' );

	// The squared distance to the closest point so far, its triangle and its object. A closer triangle
	// writes these alone and the result is derived from them once the traversal is complete.
	const closestDistanceSq = float().toVar( 'bvh_cppDistanceSq' );
	const closestTriangle = uint().toVar( 'bvh_cppTriangle' );
	const closestObject = uint().toVar( 'bvh_cppObject' );

	// Declares the vertices "worldA", "worldB" and "worldC" of the triangle "triIndex" in world space
	// and the "barycoord" of its point closest to "point". It needs "triIndex", "indexOffset",
	// "attributesOffset", "toWorld" and "point" in scope and also declares what "readTriangle" does:
	// "edge1", "edge2", "a" and, by layout, "base" or "indices".
	const closestPointSnippet = wgslTagCode/* wgsl */`
		${ readTriangle( bvhData ) }
		let worldA = ( toWorld * vec4f( a, 1.0 ) ).xyz;
		let worldB = worldA + ( toWorld * vec4f( edge1, 0.0 ) ).xyz;
		let worldC = worldA + ( toWorld * vec4f( edge2, 0.0 ) ).xyz;
		let barycoord = ${ closestPointToTriangle }( point, worldA, worldB, worldC );
	`;

	const traversal = bvhData.getShapecastFn( {
		name: 'bvh_ClosestPointToPointTraversal',
		shapeStruct: 'vec3f',
		resultStruct: pointQueryResultStruct,

		nodeDistanceFn: wgslTagFn/* wgsl */`
			fn cppNodeDistance( point: vec3f, node: ${ bvhNodeStruct }, result: ptr<function, ${ pointQueryResultStruct }> ) -> vec4f {

				// decodes the bounds as "bvh_childBounds" of "getShapecastFn.js" does, inline as calling it is slower
				const SHIFTS = vec4u( 0u, 8u, 16u, 24u );
				let exponents = ( vec3u( node.exponents ) >> vec3u( 0u, 8u, 16u ) ) & vec3u( 0xffu );
				let scale = bitcast<vec3f>( exponents << vec3u( 23u ) );

				// the gap between the point and the four children on each axis
				let minX = vec4f( ( vec4u( node.bounds[ 0 ] ) >> SHIFTS ) & vec4u( 0xffu ) );
				let minY = vec4f( ( vec4u( node.bounds[ 1 ] ) >> SHIFTS ) & vec4u( 0xffu ) );
				let minZ = vec4f( ( vec4u( node.bounds[ 2 ] ) >> SHIFTS ) & vec4u( 0xffu ) );
				let maxX = vec4f( ( vec4u( node.bounds[ 3 ] ) >> SHIFTS ) & vec4u( 0xffu ) );
				let maxY = vec4f( ( vec4u( node.bounds[ 4 ] ) >> SHIFTS ) & vec4u( 0xffu ) );
				let maxZ = vec4f( ( vec4u( node.bounds[ 5 ] ) >> SHIFTS ) & vec4u( 0xffu ) );
				let nodePoint = point - node.origin;
				let dx = max( max( minX * scale.x - nodePoint.x, nodePoint.x - maxX * scale.x ), vec4f( 0.0 ) );
				let dy = max( max( minY * scale.y - nodePoint.y, nodePoint.y - maxY * scale.y ), vec4f( 0.0 ) );
				let dz = max( max( minZ * scale.z - nodePoint.z, nodePoint.z - maxZ * scale.z ), vec4f( 0.0 ) );

				let axisWeights = ${ metric };
				let distanceSq = axisWeights.x * dx * dx + axisWeights.y * dy * dy + axisWeights.z * dz * dz;

				// skip the unused children and the bounds farther than the closest point so far
				return select( distanceSq, vec4f( - 1.0 ), ( minX > maxX ) | ( distanceSq >= vec4f( ${ closestDistanceSq } ) ) );

			}
		`,

		intersectRangeFn: wgslTagFn /* wgsl */`
			fn cppIntersectsRange( shape: vec3f, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ pointQueryResultStruct }> ) -> bool {

				var didHit = false;
				let toWorld = ${ scratchToWorldMat };

				// the triangles are tested in world space, so against the point of the query rather than "shape"
				let point = ${ worldPoint };
				for ( var triIndex = offset; triIndex < offset + count; triIndex ++ ) {

					${ closestPointSnippet }
					let delta = point - ( barycoord.x * worldA + barycoord.y * worldB + barycoord.z * worldC );
					let distSq = dot( delta, delta );
					if ( distSq < ${ closestDistanceSq } ) {

						${ closestDistanceSq } = distSq;
						${ closestTriangle } = triIndex;
						didHit = true;

					}

				}

				return didHit;

			}
		`,

		resetShapeFn: wgslTagFn/* wgsl */`
			fn cppResetShape( objectIndex: u32 ) -> void {

				// the top-level bounds are in world space
				${ metric } = vec3f( 1.0 );

			}
		`,

		transformShapeFn: wgslTagFn/* wgsl */`
			fn cppTransformShape( shape: ptr<function, vec3f>, objectIndex: u32 ) -> bool {

				let toWorld = ${ objects }[ objectIndex ].matrixWorld;
				let toLocal = ${ objects }[ objectIndex ].inverseMatrixWorld;
				${ scratchToWorldMat } = toWorld;
				*shape = ( toLocal * vec4f( *shape, 1.0 ) ).xyz;

				// three.js gives the inverse of a singular matrix as zeros, which leaves no local point to
				// test the nodes of the object against, so none of them are skipped
				if ( toLocal[ 3 ].w == 0.0 ) {

					${ metric } = vec3f( 0.0 );
					return true;

				}

				// The squared length of a local offset in world space is at least its squared components
				// weighted by the diagonal of the Gram matrix less the other terms of each row. This is
				// exact without a shear.
				let x = toWorld[ 0 ].xyz;
				let y = toWorld[ 1 ].xyz;
				let z = toWorld[ 2 ].xyz;
				let lengthSq = vec3f( dot( x, x ), dot( y, y ), dot( z, z ) );
				let skew = abs( vec3f( dot( x, y ), dot( x, z ), dot( y, z ) ) );
				let diagonal = lengthSq - vec3f( skew.x + skew.y, skew.x + skew.z, skew.y + skew.z );

				// It is also at least its squared length times "isotropic", a lower bound of the smallest
				// eigenvalue of the Gram matrix, which takes over where a strong shear leaves the diagonal below it.
				let det = dot( x, cross( y, z ) );
				let trace = lengthSq.x + lengthSq.y + lengthSq.z;
				let isotropic = 4.0 * det * det / ( trace * trace );
				${ metric } = select( vec3f( isotropic ), diagonal, all( diagonal >= vec3f( isotropic ) ) );
				return true;

			}
		`,

		transformResultFn: wgslTagFn/* wgsl */`
			fn cppTransformResult( result: ptr<function, ${ pointQueryResultStruct }>, objectIndex: u32 ) -> void {

				${ closestObject } = objectIndex;

			}
		`,
	} );

	const fn = wgslTagFn/* wgsl */`
		fn bvh_ClosestPointToPoint( point: vec3f, result: ptr<function, ${ pointQueryResultStruct }> ) -> bool {

			${ worldPoint } = point;
			${ metric } = vec3f( 1.0 );
			${ closestDistanceSq } = select( ${ FLT_MAX }, result.distanceSq, result.found );
			if ( ! ${ traversal }( point, result ) ) {

				return false;

			}

			// derive the result from the closest triangle, once the traversal is complete
			let objectIndex = ${ closestObject };
			let toWorld = ${ objects }[ objectIndex ].matrixWorld;
			let indexOffset = ${ objects }[ objectIndex ].indexOffset;
			let attributesOffset = ${ objects }[ objectIndex ].attributesOffset;
			let triIndex = ${ closestTriangle };
			${ closestPointSnippet }
			let closestPoint = barycoord.x * worldA + barycoord.y * worldB + barycoord.z * worldC;
			let delta = point - closestPoint;
			let normal = normalize( cross( worldA - worldB, worldB - worldC ) );
			result.closestPoint = closestPoint;
			result.barycoord = barycoord;
			result.distanceSq = dot( delta, delta );
			result.faceNormal = normal;
			result.side = sign( dot( normal, delta ) );

			// "readTriangle" reads the indices in one of the two layouts only
			result.faceIndices = vec4u( ${ getTriangleIndices }( triIndex, indexOffset ), triIndex );
			result.objectIndex = objectIndex;
			result.found = true;
			return true;

		}
	`;

	fn.outputType = pointQueryResultStruct;
	fn.functionName = 'bvh_ClosestPointToPoint';
	return fn;

}

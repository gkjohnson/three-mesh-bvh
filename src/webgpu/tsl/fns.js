/** @import { FunctionNode } from 'three/tsl'; */
import { wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { rayIntersectionResultStruct, rayStruct, bvhNodeBoundsStruct } from './structs.js';

/**
 * WGSL function node that finds the closest point on a triangle to `p` and returns the barycoord.
 * @type {FunctionNode}
 * @section TSL Functions
 */
export const closestPointToTriangle = wgslTagFn/* wgsl */`
	// fn
	// Voronoi region tests from Ericson's "Real-Time Collision Detection" (section 5.1.5), matching
	// Triangle.closestPointToPoint.
	fn closestPointToTriangle(
		p: vec3f,
		v0: vec3f,
		v1: vec3f,
		v2: vec3f
	) -> vec3f {

		let ab = v1 - v0;
		let ac = v2 - v0;

		// vertex region of v0
		let ap = p - v0;
		let d1 = dot( ab, ap );
		let d2 = dot( ac, ap );
		if ( d1 <= 0.0 && d2 <= 0.0 ) {

			return vec3f( 1.0, 0.0, 0.0 );

		}

		// vertex region of v1
		let bp = p - v1;
		let d3 = dot( ab, bp );
		let d4 = dot( ac, bp );
		if ( d3 >= 0.0 && d4 <= d3 ) {

			return vec3f( 0.0, 1.0, 0.0 );

		}

		// edge region of v0 - v1
		let vc = d1 * d4 - d3 * d2;
		if ( vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 ) {

			let v = d1 / ( d1 - d3 );
			return vec3f( 1.0 - v, v, 0.0 );

		}

		// vertex region of v2
		let cp = p - v2;
		let d5 = dot( ab, cp );
		let d6 = dot( ac, cp );
		if ( d6 >= 0.0 && d5 <= d6 ) {

			return vec3f( 0.0, 0.0, 1.0 );

		}

		// edge region of v0 - v2
		let vb = d5 * d2 - d1 * d6;
		if ( vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 ) {

			let w = d2 / ( d2 - d6 );
			return vec3f( 1.0 - w, 0.0, w );

		}

		// edge region of v1 - v2
		let va = d3 * d6 - d5 * d4;
		if ( va <= 0.0 && ( d4 - d3 ) >= 0.0 && ( d5 - d6 ) >= 0.0 ) {

			let w = ( d4 - d3 ) / ( ( d4 - d3 ) + ( d5 - d6 ) );
			return vec3f( 0.0, 1.0 - w, w );

		}

		// face region
		let denom = 1.0 / ( va + vb + vc );
		let v = vb * denom;
		let w = vc * denom;
		return vec3f( 1.0 - v - w, v, w );

	}
`;

/**
 * WGSL function node that tests a ray against a single triangle and returns an
 * {@link rayIntersectionResultStruct} result. Useful when writing a custom `intersectRangeFn`
 * for {@link BVHComputeData#getShapecastFn}.
 * @type {FunctionNode}
 * @section TSL Functions
 */
export const intersectRayTriangle = wgslTagFn/* wgsl */ `
	// fn
	fn intersectRayTriangle( ray: ${ rayStruct }, a: vec3f, b: vec3f, c: vec3f, threshold: f32 ) -> ${ rayIntersectionResultStruct } {

		const DET_EPSILON = 1e-15;

		var result: ${ rayIntersectionResultStruct };
		result.didHit = false;

		let edge1 = b - a;
		let edge2 = c - a;
		let n = cross( edge1, edge2 );

		let det = - dot( ray.direction, n );
		if ( abs( det ) < DET_EPSILON ) {

			return result;

		}

		let invdet = 1.0 / det;

		let AO = ray.origin - a;
		let DAO = cross( AO, ray.direction );

		let u = dot( edge2, DAO ) * invdet;
		if ( u < 0.0 || u > 1.0 ) {

			return result;

		}

		let v = - dot( edge1, DAO ) * invdet;
		if ( v < 0.0 || u + v > 1.0 ) {

			return result;

		}

		let t = dot( AO, n ) * invdet;
		let w = 1.0 - u - v;
		if ( t < threshold ) {

			return result;

		}

		result.didHit = true;
		result.barycoord = vec3f( w, u, v );
		result.dist = t;
		result.side = sign( det );
		result.normal = result.side * normalize( n );

		return result;

	}
`;

/**
 * WGSL function node that builds a camera ray (origin + direction) from an NDC coordinate,
 * the camera's world matrix, and its inverse projection matrix. Works for both
 * perspective and orthographic projections. The origin sits on the near plane, the returned
 * direction is normalized, and "maxDist" is the world-space distance to the far plane so
 * traversal clips there.
 * @type {FunctionNode}
 * @section TSL Functions
 */
export const ndcToCameraRay = wgslTagFn/* wgsl */`
	// fn
	fn ndcToCameraRay( ndc: vec2f, cameraToWorld: mat4x4f, inverseProjection: mat4x4f ) -> ${ rayStruct } {

		var homogeneous = vec4f();
		var ray: ${ rayStruct };

		// unproject in camera space: folding the camera translation into the inverse projection
		// loses the direction to float precision once the camera is far from the world origin
		homogeneous = inverseProjection * vec4f( ndc, 0.0, 1.0 );
		let nearPoint = homogeneous.xyz / homogeneous.w;

		// take the direction from the z = 0.5 point rather than the far plane, whose w loses
		// precision for large far / near ratios
		homogeneous = inverseProjection * vec4f( ndc, 0.5, 1.0 );
		let toMidPoint = ( cameraToWorld * vec4f( ( homogeneous.xyz / homogeneous.w ) - nearPoint, 0.0 ) ).xyz;

		homogeneous = inverseProjection * vec4f( ndc, 1.0, 1.0 );
		let toFarPlane = ( cameraToWorld * vec4f( ( homogeneous.xyz / homogeneous.w ) - nearPoint, 0.0 ) ).xyz;

		ray.origin = ( cameraToWorld * vec4f( nearPoint, 1.0 ) ).xyz;
		ray.direction = normalize( toMidPoint );
		ray.maxDist = length( toFarPlane );

		return ray;

	}
`;


/**
 * Decodes one child's bounds of a GPU BVH node - the three words holding its six 16 bit steps from the
 * frame "origin" / "step". The multiply-add may or may not be fused depending on the GPU, and the packer
 * keeps the box conservative either way.
 * @private
 * @type {FunctionNode}
 */
export const bvhDecodeBounds = wgslTagFn/* wgsl */`
	// fn
	fn bvhDecodeBounds( a: u32, b: u32, c: u32, origin: vec3f, step: vec3f ) -> ${ bvhNodeBoundsStruct } {

		let bMin = origin + vec3f( f32( a & 0xffffu ), f32( a >> 16u ), f32( b & 0xffffu ) ) * step;
		let bMax = origin + vec3f( f32( b >> 16u ), f32( c & 0xffffu ), f32( c >> 16u ) ) * step;

		var bounds: ${ bvhNodeBoundsStruct };
		bounds.min = array<f32, 3>( bMin.x, bMin.y, bMin.z );
		bounds.max = array<f32, 3>( bMax.x, bMax.y, bMax.z );
		return bounds;

	}
`;

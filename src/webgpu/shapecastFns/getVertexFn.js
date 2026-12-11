/** @import { BVHComputeData } from '../BVHComputeData.js' */
/** @import { AttributeLayout } from '../utils/packBVHBufferUtils.js' */
/** @import { Node } from 'three/webgpu' */
import { wgslTagCode, wgslTagFn } from '../nodes/WGSLTagFnNode.js';

/**
 * Builds the `getTriangleIndices` function: reads the vertex indices of a triangle from the index
 * data of a geometry, which starts at "indexOffset" in the geometry buffer. The triangle index and
 * the returned vertex indices are relative to that geometry.
 *
 * @private
 * @param {BVHComputeData} bvhData
 * @returns {Function} TSL function node.
 */
export function getTriangleIndicesFn( bvhData ) {

	const { storage } = bvhData;
	if ( bvhData.inlineTriangles ) {

		// an index is the last word of each vec4 of the triangle's record
		return wgslTagFn/* wgsl */`
			// fn
			fn bvh_getTriangleIndices( triIndex: u32, indexOffset: u32 ) -> vec3u {

				let base = indexOffset + triIndex * 3u;
				return vec3u(
					${ storage.triangles }[ base ].w,
					${ storage.triangles }[ base + 1u ].w,
					${ storage.triangles }[ base + 2u ].w,
				);

			}
		`;

	}

	return wgslTagFn/* wgsl */`
		// fn
		fn bvh_getTriangleIndices( triIndex: u32, indexOffset: u32 ) -> vec3u {

			let base = indexOffset + triIndex * 3u;
			return vec3u(
				${ storage.geometry }[ base ],
				${ storage.geometry }[ base + 1u ],
				${ storage.geometry }[ base + 2u ],
			);

		}
	`;

}

/**
 * WGSL that declares the positions of the triangle "triIndex" for a ray test: the edge "edge1" from
 * its first vertex "a" to its second and the edge "edge2" to its third, from the "indexOffset" and
 * "attributesOffset" in scope. It is source rather than a function so that nothing is called per
 * triangle in a loop over them, and the one place the two layouts of the positions differ.
 *
 * @private
 * @param {BVHComputeData} bvhData
 * @returns {Node} WGSL code node.
 */
export function readTriangle( bvhData ) {

	const { storage, fns } = bvhData;
	if ( bvhData.inlineTriangles ) {

		return wgslTagCode/* wgsl */`
			let base = indexOffset + triIndex * 3u;
			let edge1 = bitcast<vec3f>( ${ storage.triangles }[ base ].xyz );
			let edge2 = bitcast<vec3f>( ${ storage.triangles }[ base + 1u ].xyz );
			let a = bitcast<vec3f>( ${ storage.triangles }[ base + 2u ].xyz );
		`;

	}

	return wgslTagCode/* wgsl */`
		let indices = ${ fns.getTriangleIndices }( triIndex, indexOffset );
		let a = ${ fns.getVertexPosition }( indices.x, attributesOffset );
		let edge1 = ${ fns.getVertexPosition }( indices.y, attributesOffset ) - a;
		let edge2 = ${ fns.getVertexPosition }( indices.z, attributesOffset ) - a;
	`;

}

/**
 * Builds the `getTriangle` function: reads the positions of a triangle for a ray test as the edge
 * from its first vertex to its second, the edge to its third and its first vertex.
 *
 * @private
 * @param {BVHComputeData} bvhData
 * @returns {Function} TSL function node.
 */
export function getTriangleFn( bvhData ) {

	return wgslTagFn/* wgsl */`
		// fn
		fn bvh_getTriangle( triIndex: u32, indexOffset: u32, attributesOffset: u32 ) -> mat3x3f {

			${ readTriangle( bvhData ) }
			return mat3x3f( edge1, edge2, a );

		}
	`;

}

/**
 * Builds the `getVertex` function: reads the attributes of a vertex of an object's geometry from the
 * packed attribute data into the attribute struct. The body emits one line per attribute, so this
 * must be built after `update` has resolved the attribute layout.
 *
 * @private
 * @param {BVHComputeData} bvhData
 * @param {AttributeLayout} layout
 * @returns {Function} TSL function node.
 */
export function getVertexFn( bvhData, layout ) {

	const { storage, structs } = bvhData;

	const readBody = layout
		.members
		.map( ( { name, type, offset, size } ) => {

			const x = offset;
			const y = offset + 1;
			const z = offset + 2;
			const w = offset + 3;
			if ( type === 'oct16' ) {

				// see "packOct16": u is snorm16, v is a sign-extended 15-bit snorm, the top bit is the sign of w
				return /* wgsl */`
					{
						let word = ( *attributes )[ base + ${ x }u ];
						let u = unpack2x16snorm( word ).x;
						let v = max( f32( bitcast<i32>( word << 1u ) >> 17u ) / 16383.0, - 1.0 );
						var n = vec3f( u, v, 1.0 - abs( u ) - abs( v ) );
						let t = max( - n.z, 0.0 );
						n.x += select( t, - t, n.x >= 0.0 );
						n.y += select( t, - t, n.y >= 0.0 );
						result.${ name } = vec4f( normalize( n ), select( 1.0, - 1.0, ( word & 0x80000000u ) != 0u ) );
					}
				`;

			} else if ( type === '2x16float' ) {

				return /* wgsl */`
					result.${ name } = unpack2x16float( ( *attributes )[ base + ${ x }u ] );
				`;

			} else if ( type === '4x16float' ) {

				return /* wgsl */`
					result.${ name } = vec4f(
						unpack2x16float( ( *attributes )[ base + ${ x }u ] ),
						unpack2x16float( ( *attributes )[ base + ${ y }u ] ),
					);
				`;

			} else if ( size === 1 ) {

				return /* wgsl */`
					result.${ name } = bitcast<f32>( ( *attributes )[ base + ${ x }u ] );
				`;

			} else if ( size === 2 ) {

				return /* wgsl */`
					result.${ name } = bitcast<vec2f>( vec2u(
						( *attributes )[ base + ${ x }u ],
						( *attributes )[ base + ${ y }u ],
					) );
				`;

			} else if ( size === 3 ) {

				return /* wgsl */`
					result.${ name } = bitcast<vec3f>( vec3u(
						( *attributes )[ base + ${ x }u ],
						( *attributes )[ base + ${ y }u ],
						( *attributes )[ base + ${ z }u ],
					) );
				`;

			} else {

				return /* wgsl */`
					result.${ name } = bitcast<vec4f>( vec4u(
						( *attributes )[ base + ${ x }u ],
						( *attributes )[ base + ${ y }u ],
						( *attributes )[ base + ${ z }u ],
						( *attributes )[ base + ${ w }u ],
					) );
				`;

			}

		} )
		.join( '\n' );

	return wgslTagFn/* wgsl */`
		// fn
		fn bvh_getVertex( index: u32, attributesOffset: u32 ) -> ${ structs.attributes } {

			let attributes = &${ storage.geometry };
			let base = attributesOffset + index * ${ layout.stride }u;

			var result: ${ structs.attributes };
			${ readBody }
			return result;

		}
	`;

}

/**
 * Builds the `getVertexPosition` function: reads only the position of a vertex of an object's
 * geometry from the packed attribute data, so traversal doesn't unpack the whole attribute struct.
 *
 * @private
 * @param {BVHComputeData} bvhData
 * @param {AttributeLayout} layout
 * @returns {Function} TSL function node.
 */
export function getVertexPositionFn( bvhData, layout ) {

	const { storage } = bvhData;

	const { offset } = layout.members.find( member => member.name === 'position' );
	return wgslTagFn/* wgsl */`
		// fn
		fn bvh_getVertexPosition( index: u32, attributesOffset: u32 ) -> vec3f {

			let base = attributesOffset + index * ${ layout.stride }u;
			return bitcast<vec3f>( vec3u(
				${ storage.geometry }[ base + ${ offset }u ],
				${ storage.geometry }[ base + ${ offset + 1 }u ],
				${ storage.geometry }[ base + ${ offset + 2 }u ],
			) );

		}
	`;

}

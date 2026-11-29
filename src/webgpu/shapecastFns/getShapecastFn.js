/** @import { StructTypeNode } from 'three/webgpu' */
/** @import { BVHComputeData } from '../BVHComputeData.js' */
import { wgslTagCode, wgslTagFn } from '../nodes/WGSLTagFnNode.js';
import { bvhNodeStruct, bvhNodeBoundsStruct } from '../tsl/structs.js';
import { BVH_STACK_DEPTH } from '../tsl/constants.js';
import { NOT_INTERSECTED, STOP_TRAVERSAL } from '../../core/Constants.js';

/**
 * Builds a WGSL shapecast function that traverses the TLAS and per-cluster BLAS in a single
 * merged stack/loop for a custom shape type. The returned function signature is:
 * `fn name( shape: ShapeStruct[, result: ptr<function, ResultStruct>] ) -> bool`
 *
 * @private
 * @param {BVHComputeData} bvhData - The compute data whose storage buffers are referenced.
 * @param {Object} options
 * @param {string} [options.name] - Function name. Defaults to a random identifier.
 * @param {StructTypeNode} options.shapeStruct - TSL struct or definition describing the query shape.
 * @param {StructTypeNode|null} [options.resultStruct] - TSL struct for the accumulated result, or null.
 * @param {Function|null} [options.prefixFn] - function node that runs before the bvh traversal - useful for resetting or initializing necessary module variables.
 * @param {Function|null} [options.boundsOrderFn] - function node controlling child traversal order, called with the shape,
 * the axis that splits two sets of children and the bounds of each set. Returns whether to traverse the first set first.
 * @param {Function} [options.intersectsBoundsFn] - function node testing the shape against a BVH node's bounds.
 * @param {Function|null} [options.intersectsNodeFn] - function node testing the shape against the bounds of the four children of
 * a `BVHNode` at once, returning a bit per intersected child. Replaces `intersectsBoundsFn` where the tests can be vectorized.
 * @param {Function} options.intersectRangeFn - function node testing a leaf triangle range, called with the shape,
 * the range's triangle offset and count, the "indexOffset" and "attributesOffset" of the geometry being traversed
 * to pass to `fns.getTriangleIndices` and `fns.getVertexPosition`, and the result.
 * Returns `NOT_INTERSECTED` (0), `INTERSECTED` (1), or `STOP_TRAVERSAL` (3, a hit that ends the entire traversal
 * after running `transformResultFn` and `resetShapeFn`). Boolean returns remain supported: false misses and true hits without stopping.
 * @param {Function|null} [options.transformShapeFn] - function node that transforms the shape into object local space.
 * Returns whether to traverse the object. When returning false the shape and any per-object state must be left
 * untouched, since `resetShapeFn` is not called for a skipped object.
 * @param {Function|null} [options.transformResultFn] - function node that transforms a hit result back to world space.
 * @param {Function|null} [options.resetShapeFn] - function node called after each BLAS traversal to reset any per-object state set by `transformShapeFn`.
 * @returns {Function} TSL function node for the traversal.
 */
// the flags of a leaf child and of an unused child, as written by "packBVHBufferUtils"
const LEAF_FLAG = 0x80000000;
const EMPTY_CHILD = LEAF_FLAG;

const childBounds = wgslTagFn/* wgsl */`
	fn bvh_childBounds( node: ${ bvhNodeStruct }, i: u32 ) -> ${ bvhNodeBoundsStruct } {

		var result: ${ bvhNodeBoundsStruct };
		for ( var c = 0; c < 3; c ++ ) {

			result.min[ c ] = node.boundsMin[ c ][ i ];
			result.max[ c ] = node.boundsMax[ c ][ i ];

		}

		return result;

	}
`;

const unionBounds = wgslTagFn/* wgsl */`
	fn bvh_unionBounds( a: ${ bvhNodeBoundsStruct }, b: ${ bvhNodeBoundsStruct } ) -> ${ bvhNodeBoundsStruct } {

		var result: ${ bvhNodeBoundsStruct };
		for ( var i = 0; i < 3; i ++ ) {

			result.min[ i ] = min( a.min[ i ], b.min[ i ] );
			result.max[ i ] = max( a.max[ i ], b.max[ i ] );

		}

		return result;

	}
`;

export function getShapecastFn( bvhData, options ) {

	// TODO: test with and verify use with TSL Fn - both passing them as arguments,
	// calling the function from a TSL Fn.
	// TODO: revisit the semantics and mental model of "transformShapeFn" and "transformResultFn".
	// Are they "before" and "after" hooks? Should they include words implying a direction of transform?
	// eg "toLocal" / "toWorld"?
	const {
		name = `bvh_shapecast_fn_${ Math.random().toString( 36 ).substring( 2, 7 ) }`,
		shapeStruct,
		resultStruct = null,

		prefixFn = null,
		boundsOrderFn = null,
		intersectsBoundsFn = null,
		intersectsNodeFn = null,
		intersectRangeFn,
		transformShapeFn = null,
		transformResultFn = null,
		resetShapeFn = null,
	} = options;

	// these are proxy nodes, so they can be referenced before the storage buffers exist
	const { nodes, objects } = bvhData.storage;

	let prefixSnippet = '';
	if ( prefixFn ) {

		prefixSnippet = wgslTagCode/* wgsl */`${ prefixFn }();`;

	}

	// handle optional functions
	let transformResultSnippet = '';
	if ( transformResultFn ) {

		transformResultSnippet = wgslTagCode/* wgsl */`${ transformResultFn }( result, objectIndex );`;

	}

	let transformShapeSnippet = '';
	if ( transformShapeFn ) {

		transformShapeSnippet = wgslTagCode/* wgsl */`enterObject = ${ transformShapeFn }( &localShape, objectIndex );`;

	}

	let resetShapeSnippet = '';
	if ( resetShapeFn ) {

		resetShapeSnippet = wgslTagCode/* wgsl */`${ resetShapeFn }( objectIndex );`;

	}

	const resultPtrSnippet = resultStruct ? wgslTagCode/* wgsl */`result: ptr<function, ${ resultStruct }>` : '';
	const resultArg = resultStruct ? 'result' : '';

	// The children of a node are two pairs. "boundsOrderFn" orders the pairs and the children of each.
	let orderSnippet = '';
	if ( boundsOrderFn ) {

		orderSnippet = wgslTagCode/* wgsl */`
			let axes = node.children[ 0 ].y >> 24u;
			pairOrder = ${ boundsOrderFn }( localShape, axes & 3u, ${ unionBounds }( ${ childBounds }( node, 0 ), ${ childBounds }( node, 1 ) ), ${ unionBounds }( ${ childBounds }( node, 2 ), ${ childBounds }( node, 3 ) ) );
			leftOrder = ${ boundsOrderFn }( localShape, ( axes >> 2u ) & 3u, ${ childBounds }( node, 0 ), ${ childBounds }( node, 1 ) );
			rightOrder = ${ boundsOrderFn }( localShape, ( axes >> 4u ) & 3u, ${ childBounds }( node, 2 ), ${ childBounds }( node, 3 ) );
		`;

	}

	// tests the bounds of every used child, one at a time unless "intersectsNodeFn" tests them together
	const hitsSnippet = intersectsNodeFn ? wgslTagCode/* wgsl */`
		let used = vec4u( node.children[ 0 ].y, node.children[ 1 ].y, node.children[ 2 ].y, node.children[ 3 ].y ) != vec4u( ${ EMPTY_CHILD }u );
		let hits = ${ intersectsNodeFn }( localShape, node, ${ resultArg } ) & dot( vec4u( used ), vec4u( 1u, 2u, 4u, 8u ) );
	` : wgslTagCode/* wgsl */`
		var hits = 0u;
		for ( var i = 0u; i < 4u; i ++ ) {

			hits |= u32( node.children[ i ].y != ${ EMPTY_CHILD }u && ${ intersectsBoundsFn }( localShape, ${ childBounds }( node, i ), ${ resultArg } ) != 0u ) << i;

		}
	`;

	// The TLAS and per-cluster BLAS are traversed with a single shared stack and loop. A thread
	// inside a cluster's BLAS ( using its transformed localShape ) and a thread still in the TLAS
	// run the same loop body, keeping SIMD lanes converged instead of recursing into a separate
	// BLAS fn.
	const tlasFn = wgslTagFn/* wgsl */`
		// fn
		fn ${ name }( shape: ${ shapeStruct }, ${ resultPtrSnippet } ) -> bool {

			${ prefixSnippet }

			var didHit = false;

			var isTLAS = true;
			var pointer: i32 = 0;
			var stack: array<vec2u, ${ BVH_STACK_DEPTH }>;

			var blasDidHit: bool = false;
			var objectIndex: u32 = 0;
			var indexOffset: u32 = 0;
			var attributesOffset: u32 = 0;
			var localShape: ${ shapeStruct } = shape;

			// the stack depth the current cluster's BLAS drains back down to once it is complete
			var tlasReset: i32 = 0;

			loop {

				// The cluster's BLAS has drained back to its TLAS leaf. Finalize the cluster that
				// was just traversed and resume the TLAS.
				if ( ! isTLAS && tlasReset == pointer ) {

					if ( blasDidHit ) {

						blasDidHit = false;
						didHit = true;
						${ transformResultSnippet }

					}

					${ resetShapeSnippet }

					objectIndex = 0;
					isTLAS = true;
					localShape = shape;

				}

				// check if we've finished all nodes on the stack (or overrun the stack)
				if ( pointer < 0 || pointer >= i32( ${ BVH_STACK_DEPTH } ) ) {

					break;

				}

				// an entry is a child of a node, whose bounds the node has already tested
				let entry = stack[ pointer ];
				pointer = pointer - 1;

				let isLeaf = entry.y >= ${ LEAF_FLAG }u;
				if ( isLeaf ) {

					if ( isTLAS ) {

						// the leaf encodes the object index in the low 24 bits and the node index of
						// the cluster subtree, which is pushed directly as the BLAS entry node. Each
						// TLAS leaf references one cluster.
						objectIndex = entry.y & 0x00ffffffu;

						let objectRecord = ${ objects }[ objectIndex ];
						if ( objectRecord.visible != 0u ) {

							// Transform shape into object local space. A hook that returns false leaves
							// the shape and any per-object state untouched so the TLAS walk continues as is.
							var enterObject = true;
							localShape = shape;
							${ transformShapeSnippet }

							if ( enterObject ) {

								tlasReset = pointer;
								isTLAS = false;
								blasDidHit = false;

								// where the object's geometry starts, passed to the range function
								indexOffset = objectRecord.indexOffset;
								attributesOffset = objectRecord.attributesOffset;

								pointer = pointer + 1;
								stack[ pointer ] = vec2u( entry.x, 0u );

							}

						}

					} else {

						let count = entry.y & 0x0000ffffu;
						let offset = entry.x;
						// Cast bool callbacks to u32 to preserve their existing hit / miss behavior.
						let rangeResult = u32( ${ intersectRangeFn }( localShape, offset, count, indexOffset, attributesOffset, ${ resultArg } ) );
						blasDidHit = rangeResult != ${ NOT_INTERSECTED }u || blasDidHit;
						if ( rangeResult == ${ STOP_TRAVERSAL }u ) {

							${ transformResultSnippet }
							${ resetShapeSnippet }
							return true;

						}

					}

				} else {

					// test every child here, pushing the farther ones first so the nearest is popped next
					let node = ${ nodes }[ entry.x ];
					${ hitsSnippet }

					var pairOrder = false;
					var leftOrder = false;
					var rightOrder = false;
					${ orderSnippet }

					let l = select( 1u, 0u, leftOrder );
					let r = select( 3u, 2u, rightOrder );
					let order = select( vec4u( r, 5u - r, l, 1u - l ), vec4u( l, 1u - l, r, 5u - r ), pairOrder );
					for ( var i = 3; i >= 0; i -- ) {

						let child = order[ i ];
						if ( ( ( hits >> child ) & 1u ) != 0u ) {

							pointer = pointer + 1;
							stack[ pointer ] = node.children[ child ];

						}

					}

				}

			}

			return didHit;

		}
	`;

	tlasFn.outputType = resultStruct;
	tlasFn.functionName = name;

	return tlasFn;

}

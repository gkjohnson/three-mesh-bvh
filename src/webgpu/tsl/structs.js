import { StructTypeNode } from 'three/webgpu';
import { GPU_BYTES_PER_NODE } from '../utils/packBVHBufferUtils.js';

export const bvhNodeBoundsStruct = new StructTypeNode( {
	min: 'array<f32, 3>',
	max: 'array<f32, 3>',
}, 'BVHBoundingBox' );
bvhNodeBoundsStruct.getLength = () => 6;

// A node is four wide and stores the bounds of its children, so they are tested where the node is
// fetched, as in "Efficient Incoherent Ray Traversal on GPUs Through Compressed Wide BVHs" by Ylitie
// et al. The bounds are quantized to 8 bits per axis: a child spans "origin + bounds * 2 ^ exponent",
// where "origin" is the minimum of the bounds of the children and "exponents" holds the biased
// exponent of each axis. "bounds" holds one side of the four children per word, the minimums on x, y
// and z and then the maximums, and an unused child has a minimum above its maximum. A child is 16
// bits of "childHigh" above a word of "childLow": 2 bits of kind, then its node index, its first
// triangle and triangle count, or its BLAS entry node and object index.
export const bvhNodeStruct = new StructTypeNode( {
	origin: 'vec3f',
	exponents: 'uint',
	bounds: 'array<u32, 6>',
	childLow: 'array<u32, 4>',
	childHigh: 'array<u32, 2>',
}, 'BVHNode' );
bvhNodeStruct.getLength = () => GPU_BYTES_PER_NODE / 4;

// "indexOffset" and "attributesOffset" are where the object's geometry index and vertex attributes
// start in the geometry buffer, in 32-bit words. Triangle and vertex indices are relative to them.
export const objectRecordStruct = new StructTypeNode( {
	matrixWorld: 'mat4x4f',
	inverseMatrixWorld: 'mat4x4f',
	visible: 'uint',
	indexOffset: 'uint',
	attributesOffset: 'uint',
	_alignment0: 'uint',
}, 'ObjectRecord' );


/**
 * WGSL struct node representing a ray with an origin, direction, and maximum trace distance.
 * Used as the input to BVH traversal and intersection functions. Traversal ignores hits at or
 * beyond "maxDist", and a value of 0 (the zero-initialized default) means unbounded.
 * @type {StructTypeNode}
 * @section TSL Structs
 */
export const rayStruct = new StructTypeNode( {
	origin: 'vec3f',
	direction: 'vec3f',
	maxDist: 'float',
}, 'Ray' );

/**
 * WGSL struct node describing a ray–triangle intersection result, including barycentric
 * coordinates, world-space normal, hit distance, face side, triangle indices, and the
 * object index within the TLAS.
 * @type {StructTypeNode}
 * @section TSL Structs
 */
export const rayIntersectionResultStruct = new StructTypeNode( {
	indices: 'vec4u',
	normal: 'vec3f',
	didHit: 'bool',
	barycoord: 'vec3f',
	objectIndex: 'uint',
	side: 'float',
	dist: 'float',
}, 'IntersectionResult' );

/**
 * WGSL struct node describing a closest-point query result, including the world-space
 * closest point, squared distance, barycentric coordinates, face normal, side, triangle
 * indices, and the object index within the TLAS.
 *
 * Barycoord convention matches {@link rayIntersectionResultStruct}: `(bary_a, bary_b, bary_c)`
 * where each component is the weight for the corresponding vertex in `faceIndices.xyz`.
 * @type {StructTypeNode}
 * @section TSL Structs
 */
export const pointQueryResultStruct = new StructTypeNode( {
	faceIndices: 'vec4u',
	closestPoint: 'vec3f',
	found: 'bool',
	barycoord: 'vec3f',
	objectIndex: 'uint',
	faceNormal: 'vec3f',
	side: 'float',
	distanceSq: 'float',
}, 'PointQueryResult' );

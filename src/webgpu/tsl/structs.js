import { StructTypeNode } from 'three/webgpu';

export const bvhNodeBoundsStruct = new StructTypeNode( {
	min: 'array<f32, 3>',
	max: 'array<f32, 3>',
}, 'BVHBoundingBox' );
bvhNodeBoundsStruct.getLength = () => 6;

// A node is four wide and stores the bounds of its children so they are tested where the node is
// fetched. The bounds are stored per axis, each vector holding that axis of all four children, so
// they can be tested together. "children" holds a child's node index, first triangle, or BLAS entry node in x. y is 0 for
// a node, or has the top bit set for a leaf with the triangle count or object index in the low bits.
// An unused child is a leaf without triangles. Bits 24 to 29 of the first child's y hold the split
// axes that order the children.
export const bvhNodeStruct = new StructTypeNode( {
	boundsMin: 'array<vec4f, 3>',
	boundsMax: 'array<vec4f, 3>',
	children: 'array<vec2u, 4>',
}, 'BVHNode' );
bvhNodeStruct.getLength = () => 4 * bvhNodeBoundsStruct.getLength() + 8;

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

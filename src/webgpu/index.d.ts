import { BufferGeometry, Matrix4, Object3D, Vector4 } from 'three';
import { GeometryBVH, MeshBVH, SkinnedMeshBVH } from 'three-mesh-bvh';

type ComputeDataObject = Object3D | BufferGeometry | GeometryBVH;

export interface ObjectInfo {
	object: Object3D;
	instanceId: number;
	group: number;
	objectIndex: number;
	indexOffset: number;
	attributesOffset: number;
	primitiveOffset: number;
	primitiveCount: number;
}

export interface AttributeLayoutMember {
	name: string;
	type: string;
	structType: string;
	offset: number;
	size: number;
}

export interface AttributeLayout {
	members: AttributeLayoutMember[];
	stride: number;
}

export class BVHComputeData {

	autogenerateBvh: boolean;
	inlineTriangles: boolean;
	attributes: Record<string, string>;
	attributeLayout: AttributeLayout | null;
	objects: Object3D[];

	storage: {
		nodes: unknown;
		objects: unknown;
		geometry: unknown;
		triangles?: unknown;
	};

	structs: {
		objectRecord: unknown;
		attributes: unknown;
	};

	fns: {
		raycastFirstHit: unknown;
		raycastAnyHit: unknown;
		sampleTrianglePoint: unknown;
		getTriangleIndices: unknown;
		getTriangle: unknown;
		getVertex: unknown;
		getVertexPosition: unknown;
		closestPointToPoint: unknown;
	};

	constructor( objects: ComputeDataObject | ComputeDataObject[], options?: {
		attributes?: Record<string, string>;
		autogenerateBvh?: boolean;
		inlineTriangles?: boolean;
	} );

	update(): Promise<void>;
	updateTransforms(): void;
	dispose(): void;
	getRootObject(): Object3D;
	getObjectInfo( object: Object3D, instanceId?: number, group?: number ): ObjectInfo | null;
	getAllObjectInfo(): ObjectInfo[];
	getShapecastFn( options: {
		name?: string;
		shapeStruct: unknown;
		resultStruct?: unknown;
		prefixFn?: unknown;
		intersectsBoundsFn?: unknown;
		boundsDistanceFn?: unknown;
		nodeDistanceFn?: unknown;
		intersectRangeFn: unknown;
		transformShapeFn?: unknown;
		transformResultFn?: unknown;
		resetShapeFn?: unknown;
	} ): unknown;

	// override points for subclasses
	writeObjectRecord(
		info: {
			object: Object3D;
			instanceId: number;
			compositeId: number;
			group: number;
			objectIndex: number;
		},
		premultiplyMatrix: Matrix4,
		writeOffset: number,
		targetBuffer: ArrayBuffer,
	): void;

	getBVH(
		object: Object3D,
		instanceId: number,
		rangeTarget: {
			start: number;
			count: number;
			vertexStart: number;
			vertexCount: number;
		},
	): MeshBVH | SkinnedMeshBVH | null | Promise<MeshBVH | SkinnedMeshBVH | null>;

	getDefaultAttributeValue( key: string, target: Vector4 ): Vector4;

}

// structs
export const bvhNodeBoundsStruct: unknown;
export const bvhNodeStruct: unknown;
export const bvhChildBoundsStruct: unknown;
export const objectRecordStruct: unknown;
export const rayStruct: unknown;
export const rayIntersectionResultStruct: unknown;
export const pointQueryResultStruct: unknown;

// functions
export const closestPointToTriangle: unknown;
export const intersectRayTriangle: unknown;
export const ndcToCameraRay: unknown;

// constants
export const BVH_STACK_DEPTH: unknown;

// template tags for writing functions
export const wgslTagFn: ( tokens: TemplateStringsArray, ...args: unknown[] ) => unknown;
export const wgslTagCode: ( tokens: TemplateStringsArray, ...args: unknown[] ) => unknown;

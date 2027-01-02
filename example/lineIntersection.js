import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GUI } from 'three/examples/jsm/libs/lil-gui.module.min.js';
import Stats from 'three/examples/jsm/libs/stats.module.js';
import {
	acceleratedRaycast, computeBoundsTree, disposeBoundsTree, LineBVH, LineLoopBVH, LineSegmentsBVH, BVHHelper,
	SAH, CENTER, AVERAGE,
} from 'three-mesh-bvh';

THREE.Line.prototype.raycast = acceleratedRaycast;
THREE.LineLoop.prototype.raycast = acceleratedRaycast;
THREE.LineSegments.prototype.raycast = acceleratedRaycast;
THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;

const params = {
	displayBVH: false,
	displayDepth: 10,
	displayParents: false,

	useBVH: true,
	strategy: 0,
	indirect: false,
	lineType: 'Line',
	raycastThreshold: 0.01,
};

let renderer, camera, scene, controls, stats, outputContainer;
let line, helper;
let raycaster, mouse;
let sphereCollision;

init();

function init() {

	outputContainer = document.getElementById( 'output' );

	// renderer setup
	renderer = new THREE.WebGLRenderer( { antialias: true } );
	renderer.setPixelRatio( window.devicePixelRatio );
	renderer.setSize( window.innerWidth, window.innerHeight );
	renderer.setClearColor( 0x131619 );
	renderer.setAnimationLoop( render );
	document.body.appendChild( renderer.domElement );

	// scene setup
	scene = new THREE.Scene();

	// camera setup
	camera = new THREE.PerspectiveCamera( 75, window.innerWidth / window.innerHeight, 0.1, 50 );
	camera.position.set( 2, 1, 2 );
	camera.far = 100;
	camera.updateProjectionMatrix();

	// controls
	controls = new OrbitControls( camera, renderer.domElement );

	// raycaster
	raycaster = new THREE.Raycaster();
	raycaster.params.Line.threshold = params.raycastThreshold;
	mouse = new THREE.Vector2();

	// collision sphere
	sphereCollision = new THREE.Mesh(
		new THREE.SphereGeometry( 0.01, 16, 16 ),
		new THREE.MeshBasicMaterial( { color: 0xff0000, transparent: true, opacity: 0.75 } )
	);
	sphereCollision.visible = false;
	scene.add( sphereCollision );

	// stats
	stats = new Stats();
	document.body.appendChild( stats.dom );

	// generate initial geometry
	createLine();

	// GUI
	const gui = new GUI();

	const helperFolder = gui.addFolder( 'helper' );
	helperFolder.add( params, 'displayBVH' );
	helperFolder.add( params, 'displayParents' ).onChange( v => {

		helper.displayParents = v;
		helper.update();

	} );
	helperFolder.add( params, 'displayDepth', 1, 25, 1 ).name( 'depth' ).onChange( v => {

		helper.depth = parseInt( v );
		helper.update();

	} );
	helperFolder.open();

	const linesFolder = gui.addFolder( 'lines' );
	linesFolder.add( params, 'lineType', [ 'Line', 'LineSegments', 'LineLoop' ] ).onChange( createLine );
	linesFolder.add( params, 'raycastThreshold', 0.001, 0.05, 0.001 ).name( 'threshold' ).onChange( v => {

		raycaster.params.Line.threshold = v;

	} );
	linesFolder.add( params, 'useBVH' ).onChange( updateBVH );
	linesFolder.add( params, 'strategy', { CENTER, AVERAGE, SAH } ).onChange( updateBVH );
	linesFolder.add( params, 'indirect' ).onChange( updateBVH );
	linesFolder.open();

	window.addEventListener( 'resize', onWindowResize, false );
	window.addEventListener( 'pointermove', onPointerMove, false );

}

function generateCurve( segments ) {

	const points = [];
	const norm = new THREE.Vector3();
	const tangent = new THREE.Vector3();
	const v0 = new THREE.Vector3();
	const v1 = new THREE.Vector3();

	const getSurfacePoint = ( t, target ) => {

		// Torus knot parameters
		const p = 3; // number of times the knot winds around the torus longitudinally
		const q = 10; // number of times the knot winds around the torus meridionally
		const R = 1.0; // major radius
		const r = 0.4; // minor radius (tube radius)

		const theta = t * Math.PI * 2;
		const phi = p * theta;
		const psi = q * theta;

		const x = ( R + r * Math.cos( psi ) ) * Math.cos( phi );
		const y = ( R + r * Math.cos( psi ) ) * Math.sin( phi );
		const z = r * Math.sin( psi );

		target.set( x, y, z );

	};

	for ( let i = 0; i <= segments; i ++ ) {

		const t0 = i / segments;
		const t1 = t0 + 1e-4;

		getSurfacePoint( t0, v0 );
		getSurfacePoint( t1, v1 );

		norm.copy( v0 ).normalize();
		tangent.subVectors( v1, v0 ).normalize();

		norm.applyAxisAngle( tangent, 1000 * t0 * 2 * Math.PI );

		v0
			// .multiplyScalar( Math.sin( t0 * Math.PI ) )
			.addScaledVector( norm, 0.05 * ( Math.sin( 50 * t0 * Math.PI ) + 2 ) );
		points.push( v0.clone() );

	}

	return points;

}

function generateGeometry( lineType ) {

	const positions = [];
	const colors = [];

	const points = generateCurve( 1e6 );
	const color = new THREE.Color();
	const pushPoint = ( point, t ) => {

		color.setHSL( t * 3, 1.0, 0.6 );
		positions.push( point.x, point.y, point.z );
		colors.push( color.r, color.g, color.b );

	};

	if ( lineType === 'LineSegments' ) {

		// LineSegments primitives are independent vertex pairs, so each
		// curve segment contributes both of its endpoints.
		for ( let i = 0; i < points.length - 1; i ++ ) {

			pushPoint( points[ i ], i / ( points.length - 1 ) );
			pushPoint( points[ i + 1 ], ( i + 1 ) / ( points.length - 1 ) );

		}

	} else {

		for ( let i = 0; i < points.length - 1; i ++ ) {

			pushPoint( points[ i ], i / ( points.length - 1 ) );

		}

	}


	const geometry = new THREE.BufferGeometry();
	geometry.setAttribute( 'position', new THREE.Float32BufferAttribute( positions, 3 ) );
	geometry.setAttribute( 'color', new THREE.Float32BufferAttribute( colors, 3 ) );

	return geometry;

}

const lineTypes = {
	Line: { object: THREE.Line, bvh: LineBVH },
	LineSegments: { object: THREE.LineSegments, bvh: LineSegmentsBVH },
	LineLoop: { object: THREE.LineLoop, bvh: LineLoopBVH },
};

function createLine() {

	if ( line ) {

		scene.remove( line, helper );
		line.geometry.disposeBoundsTree();
		line.geometry.dispose();
		line.material.dispose();

	}

	const { object: LineObject } = lineTypes[ params.lineType ];
	line = new LineObject( generateGeometry( params.lineType ), new THREE.LineBasicMaterial( {
		vertexColors: true,
		linewidth: 2,
	} ) );

	helper = new BVHHelper( line, params.displayDepth );
	helper.displayParents = params.displayParents;

	scene.add( line, helper );

	updateBVH();

}

function updateBVH() {

	if ( params.useBVH ) {

		console.time( `${ params.lineType }BVH` );
		line.geometry.computeBoundsTree( {
			strategy: parseInt( params.strategy ),
			indirect: params.indirect,
			type: lineTypes[ params.lineType ].bvh,
		} );
		console.timeEnd( `${ params.lineType }BVH` );

	} else {

		line.geometry.disposeBoundsTree();

	}

	helper.update();

}

function updateRaycast() {

	raycaster.setFromCamera( mouse, camera );
	raycaster.firstHitOnly = true;

	const startTime = window.performance.now();
	const intersects = raycaster.intersectObject( line );
	const delta = window.performance.now() - startTime;

	const hit = intersects[ 0 ];
	if ( hit ) {

		sphereCollision.position.copy( hit.point );
		sphereCollision.visible = true;

	} else {

		sphereCollision.visible = false;

	}

	outputContainer.innerText = `${ delta.toFixed( 2 ) }ms`;

}

function onPointerMove( event ) {

	mouse.x = ( event.clientX / window.innerWidth ) * 2 - 1;
	mouse.y = - ( event.clientY / window.innerHeight ) * 2 + 1;

}

function onWindowResize() {

	camera.aspect = window.innerWidth / window.innerHeight;
	camera.updateProjectionMatrix();

	renderer.setSize( window.innerWidth, window.innerHeight );

}

function render() {

	if ( helper ) {

		helper.visible = params.displayBVH;

	}

	line.rotation.y = performance.now() * 1e-4;

	updateRaycast();

	renderer.render( scene, camera );

	stats.update();

}

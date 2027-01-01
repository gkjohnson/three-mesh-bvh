// Measures the WebGPU ray and closest point query throughput of the working tree.
//
//   npm run benchmark-webgpu -- --help
//
// To compare two branches, run it on each.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import puppeteer from 'puppeteer';
import { parseArgs } from 'node:util';

const USAGE = `Usage: npm run benchmark-webgpu -- [options]

  [--duration <seconds>]      Measurement duration per round (default: 5)
  [--rounds <count>]          Number of measurement rounds (default: 2)
  [--scenes <names>]          Comma-separated scene names (default: all)
  [--out <file>]              Write JSON results to this file
  [--model <file>]            Add a glTF file as the "model" scene
  [--no-inlineTriangles]      Do not store triangles inline, where BVHComputeData supports it
  [--targetLeafSize <count>]  Target leaf size for SAH mesh BVH builds
  [--help]                    Show this help
`;

const { values } = parseArgs( {
	allowNegative: true,
	options: {
		duration: { type: 'string', default: '5' },
		rounds: { type: 'string', default: '2' },
		scenes: { type: 'string' },
		out: { type: 'string' },
		model: { type: 'string' },
		inlineTriangles: { type: 'boolean', default: true },
		targetLeafSize: { type: 'string' },
		help: { type: 'boolean' },
	},
} );

if ( values.help ) {

	console.log( USAGE );
	process.exit();

}

const args = {
	...values,
	duration: Number( values.duration ),
	rounds: Number( values.rounds ),
	scenes: values.scenes?.split( ',' ),
	targetLeafSize: values.targetLeafSize && Number( values.targetLeafSize ),
};

if ( ! ( args.duration > 0 && Number.isFinite( args.duration ) ) ) throw new Error( `Invalid --duration value: ${ values.duration }` );
if ( ! ( Number.isSafeInteger( args.rounds ) && args.rounds > 0 ) ) throw new Error( `Invalid --rounds value: ${ values.rounds }` );
if ( args.targetLeafSize !== undefined && ! ( Number.isSafeInteger( args.targetLeafSize ) && args.targetLeafSize > 0 ) ) throw new Error( `Invalid --targetLeafSize value: ${ values.targetLeafSize }` );

async function main() {

	const server = await createServer( {
		configFile: false,
		root: process.cwd(),
		server: { port: 0, hmr: false, watch: null, fs: { strict: false } },
	} );

	let browser;
	try {

		await server.listen();
		browser = await puppeteer.launch( {
			headless: true,
			protocolTimeout: 0,
			args: [ '--enable-unsafe-webgpu', '--disable-frame-rate-limit', '--disable-gpu-vsync' ],
		} );

		const page = await browser.newPage();
		page.on( 'console', msg => console.log( msg.text() ) );
		page.on( 'pageerror', error => console.error( error ) );
		await page.goto( `http://localhost:${ server.httpServer.address().port }/benchmark/webgpu/` );
		await page.waitForFunction( 'window.run !== undefined' );

		const result = await page.evaluate( options => window.run( options ), {
			duration: args.duration,
			rounds: args.rounds,
			scenes: args.scenes,
			model: args.model && '/@fs/' + resolve( args.model ),
			targetLeafSize: args.targetLeafSize,
			inlineTriangles: args.inlineTriangles,
		} );
		result.head = execFileSync( 'git', [ 'rev-parse', 'HEAD' ], { encoding: 'utf8' } ).trim();
		result.browser = await browser.version();
		result.options = { targetLeafSize: args.targetLeafSize, inlineTriangles: args.inlineTriangles };

		console.log( '\n| Scene | Query | Mqueries/s | Spread |' );
		console.log( '| --- | --- | ---: | ---: |' );
		result.summary.forEach( r => {

			console.log( `| ${ r.scene } | ${ r.query } | ${ r.mqueries.toFixed( 2 ) } | ±${ ( 100 * r.spread ).toFixed( 1 ) }% |` );

		} );

		console.log( '\n| Scene | Build ms | MB |' );
		console.log( '| --- | ---: | ---: |' );
		result.scenes.forEach( r => {

			const bytes = Object.values( r.storageBytes ).reduce( ( a, b ) => a + b, 0 );
			console.log( `| ${ r.scene } | ${ r.buildMs.toFixed( 0 ) } | ${ ( bytes / 2 ** 20 ).toFixed( 2 ) } |` );

		} );

		if ( args.out ) {

			writeFileSync( args.out, JSON.stringify( result, null, '\t' ) + '\n' );

		}

		if ( result.failures.length ) {

			console.error( '\nGPU errors: ' + JSON.stringify( result.failures ) );
			process.exitCode = 1;

		}

	} finally {

		await browser?.close();
		await server.close();

	}

}

main();

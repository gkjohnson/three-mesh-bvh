import { WorkerBase } from '../src/workers/utils/WorkerBase.js';

describe( 'WorkerBase', () => {

	class TestWorker extends WorkerBase {

		getWorker() {

			// loads once the test posts "ready", and "posted" resolves when a build is sent to it
			const worker = { terminate() {} };
			worker.posted = new Promise( resolve => {

				worker.postMessage = resolve;

			} );

			return worker;

		}

		runTask( worker ) {

			// like the real workers, the build only finishes when the worker replies
			return new Promise( resolve => {

				worker.onmessage = e => resolve( e.data );
				worker.postMessage( {} );

			} );

		}

	}

	it( 'should reject a running build when disposed', async () => {

		const generator = new TestWorker();
		const { worker } = generator;
		worker.onmessage( { data: { type: 'ready' } } );

		const promise = generator.generate();
		await worker.posted;
		generator.dispose();

		await expect( promise ).rejects.toThrow( 'WorkerBase: Worker has been disposed.' );
		expect( generator.running ).toBe( false );

	} );

	it( 'should reject a build waiting for the worker to load when disposed', async () => {

		const generator = new TestWorker();
		const promise = generator.generate();
		generator.dispose();

		await expect( promise ).rejects.toThrow( 'WorkerBase: Worker has been disposed.' );
		expect( generator.running ).toBe( false );

	} );

} );

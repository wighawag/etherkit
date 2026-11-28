import {describe, it, expect, beforeEach, vi} from 'vitest';
import {createBurnerWalletProvider} from '../src/provider.js';

// Mock localStorage
const store: Record<string, string> = {};
Object.defineProperty(globalThis, 'localStorage', {
	value: {
		getItem: (key: string) => store[key] ?? null,
		setItem: (key: string, value: string) => {
			store[key] = value;
		},
		removeItem: (key: string) => {
			delete store[key];
		},
		clear: () => {},
		length: 0,
		key: () => null,
	},
	writable: true,
});

/**
 * A NODE THAT SERVES ONE REQUEST AT A TIME, as a local dev chain (EDR) does:
 * every request waits for the one before it. `hold()` puts a long `eth_call`
 * at the head of the queue that only finishes on `release()`, which is what a
 * heavy read (bleeps' editor preview, several seconds) does to everything
 * queued behind it.
 */
function createSerialNode(chainId = '0x7a69') {
	const calls: string[] = [];
	let queue: Promise<unknown> = Promise.resolve();
	let release: () => void = () => {};
	let failNextChainId = false;

	function answer(method: string): Promise<unknown> {
		switch (method) {
			case 'eth_chainId':
				if (failNextChainId) {
					failNextChainId = false;
					return Promise.reject(new Error('node not up yet'));
				}
				return Promise.resolve(chainId);
			case 'hardhat_impersonateAccount':
				return Promise.resolve(true);
			case 'eth_call':
				return new Promise<unknown>((resolve) => {
					release = () => resolve('0x');
				});
			default:
				return Promise.reject(
					Object.assign(new Error(`Method not found: ${method}`), {
						code: -32601,
					}),
				);
		}
	}

	const node = {
		request(args: {method: string; params?: unknown}): Promise<unknown> {
			calls.push(args.method);
			const result = queue.then(() => answer(args.method));
			queue = result.catch(() => undefined);
			return result;
		},
	};

	return {
		node,
		calls,
		hold: () =>
			node.request({
				method: 'eth_call',
				params: [{to: '0x0000000000000000000000000000000000000001'}],
			}),
		release: () => release(),
		failNextChainId: () => {
			failNextChainId = true;
		},
	};
}

/** Settles with the value, or with 'pending' if `promise` has not settled in `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | 'pending'> {
	return Promise.race([
		promise,
		new Promise<'pending'>((resolve) =>
			setTimeout(() => resolve('pending'), ms),
		),
	]);
}

describe('eth_chainId is answered from memory', () => {
	beforeEach(() => {
		for (const key of Object.keys(store)) {
			delete store[key];
		}
	});

	it('answers at once while the node is busy with a long eth_call', async () => {
		const serial = createSerialNode();
		const {provider} = createBurnerWalletProvider({nodeURL: serial.node});

		// The creation-time ask lands before the node gets busy.
		expect(await provider.request({method: 'eth_chainId'})).toBe('0x7a69');

		const busy = serial.hold();
		// Shown to be busy: anything that reaches the node now waits.
		expect(await within(serial.node.request({method: 'eth_chainId'}), 50)).toBe(
			'pending',
		);

		expect(await within(provider.request({method: 'eth_chainId'}), 50)).toBe(
			'0x7a69',
		);

		serial.release();
		await busy;
	});

	it('asks the node once, however many times it is asked', async () => {
		const serial = createSerialNode();
		const {provider} = createBurnerWalletProvider({nodeURL: serial.node});

		for (let i = 0; i < 5; i++) {
			expect(await provider.request({method: 'eth_chainId'})).toBe('0x7a69');
		}
		expect(serial.calls.filter((m) => m === 'eth_chainId')).toHaveLength(1);
	});

	it('does not let a held first ask hold every later request', async () => {
		// A chain still booting answers its first reads late; a request made
		// after it must not wait for that one. Until the node has answered,
		// each request asks again, and the first answer is the one remembered.
		const calls: string[] = [];
		let releaseFirst: () => void = () => {};
		let first = true;
		const node = {
			request(args: {method: string}): Promise<unknown> {
				calls.push(args.method);
				if (args.method !== 'eth_chainId') {
					return Promise.reject(new Error(`unexpected ${args.method}`));
				}
				if (first) {
					first = false;
					return new Promise((resolve) => {
						releaseFirst = () => resolve('0x7a69');
					});
				}
				return Promise.resolve('0x7a69');
			},
		};
		const {provider} = createBurnerWalletProvider({nodeURL: node});
		await vi.waitFor(() => expect(calls).toEqual(['eth_chainId']));

		expect(await within(provider.request({method: 'eth_chainId'}), 50)).toBe(
			'0x7a69',
		);
		// Remembered now: no further asks.
		expect(await provider.request({method: 'eth_chainId'})).toBe('0x7a69');
		expect(calls).toEqual(['eth_chainId', 'eth_chainId']);
		releaseFirst();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

	it('connects on the first answer, even when the creation ask is lost', async () => {
		let first = true;
		const node = {
			request(): Promise<unknown> {
				if (first) {
					first = false;
					return new Promise(() => {}); // never answers
				}
				return Promise.resolve('0x7a69');
			},
		};
		const {provider} = createBurnerWalletProvider({nodeURL: node});
		const listener = vi.fn();
		provider.on('connect', listener);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(listener).not.toHaveBeenCalled();

		expect(await provider.request({method: 'eth_chainId'})).toBe('0x7a69');
		await vi.waitFor(() =>
			expect(listener).toHaveBeenCalledWith({chainId: '0x7a69'}),
		);
	});

	it('answers from a held earlier ask when its own ask fails', async () => {
		// A later failure must not reject a request an earlier ask can still
		// answer.
		const answers: Array<(v: unknown) => void> = [];
		let n = 0;
		const node = {
			request(): Promise<unknown> {
				n++;
				if (n === 1) return new Promise((resolve) => answers.push(resolve));
				return Promise.reject(new Error('flaky'));
			},
		};
		const {provider} = createBurnerWalletProvider({nodeURL: node});
		await vi.waitFor(() => expect(n).toBe(1));
		const pending = provider.request({method: 'eth_chainId'});
		await new Promise((resolve) => setTimeout(resolve, 10));
		answers[0]('0x7a69');
		expect(await pending).toBe('0x7a69');
	});

	it("reports the request's own error when every ask fails, and asks fresh next time", async () => {
		let n = 0;
		const node = {
			request(): Promise<unknown> {
				n++;
				if (n <= 2) return Promise.reject(new Error(`fail ${n}`));
				return Promise.resolve('0x7a69');
			},
		};
		const {provider} = createBurnerWalletProvider({nodeURL: node});
		await vi.waitFor(() => expect(n).toBe(1));
		await new Promise((resolve) => setTimeout(resolve, 0));
		await expect(provider.request({method: 'eth_chainId'})).rejects.toThrow(
			'fail 2',
		);
		expect(await provider.request({method: 'eth_chainId'})).toBe('0x7a69');
		expect(n).toBe(3);
	});

	it('emits connect with the same chain id, from the same single ask', async () => {
		const serial = createSerialNode('0x539');
		const {provider} = createBurnerWalletProvider({nodeURL: serial.node});
		const listener = vi.fn();
		provider.on('connect', listener);

		await vi.waitFor(() =>
			expect(listener).toHaveBeenCalledWith({chainId: '0x539'}),
		);
		expect(await provider.request({method: 'eth_chainId'})).toBe('0x539');
		expect(serial.calls.filter((m) => m === 'eth_chainId')).toHaveLength(1);
	});

	it('asks again after a failed ask instead of caching the failure', async () => {
		const serial = createSerialNode();
		serial.failNextChainId();
		const {provider} = createBurnerWalletProvider({nodeURL: serial.node});

		// The creation-time ask fails (node not up yet); the next request asks again.
		await vi.waitFor(() =>
			expect(serial.calls.filter((m) => m === 'eth_chainId')).toHaveLength(1),
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(await provider.request({method: 'eth_chainId'})).toBe('0x7a69');
		expect(serial.calls.filter((m) => m === 'eth_chainId')).toHaveLength(2);
	});

	it('answers wallet_switchEthereumChain from the same memory while the node is busy', async () => {
		const serial = createSerialNode();
		const {provider} = createBurnerWalletProvider({nodeURL: serial.node});
		await provider.request({method: 'eth_chainId'});

		const busy = serial.hold();
		expect(
			await within(
				provider.request({
					method: 'wallet_switchEthereumChain',
					params: [{chainId: '0x7a69'}],
				}),
				50,
			),
		).toBeNull();

		serial.release();
		await busy;
	});
});

describe('the impersonation setup runs at load, not inside connect', () => {
	const IMPERSONATED = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045' as const;
	const TEST_MNEMONIC =
		'test test test test test test test test test test test junk';

	beforeEach(() => {
		for (const key of Object.keys(store)) {
			delete store[key];
		}
	});

	it('impersonates at load, so eth_accounts answers at once while the node is busy', async () => {
		store['burner-wallet:mnemonic'] = TEST_MNEMONIC;
		const serial = createSerialNode();
		const {provider} = createBurnerWalletProvider({
			nodeURL: serial.node,
			impersonateAddresses: [IMPERSONATED],
		});

		// Nobody asked for accounts, and the node was still asked to impersonate.
		await vi.waitFor(() =>
			expect(serial.calls).toContain('hardhat_impersonateAccount'),
		);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const busy = serial.hold();
		const accounts = await within(
			provider.request({method: 'eth_accounts'}) as Promise<string[]>,
			50,
		);
		expect(accounts).not.toBe('pending');
		expect((accounts as string[]).map((a) => a.toLowerCase())).toContain(
			IMPERSONATED.toLowerCase(),
		);

		serial.release();
		await busy;
	});

	it('does not impersonate against a node that has not answered yet', async () => {
		// The wrapper remembers a failed impersonation for the life of the
		// provider, so warming up against a node that is down would lose the
		// impersonated account until a reload.
		const serial = createSerialNode();
		serial.failNextChainId();
		const {provider} = createBurnerWalletProvider({
			nodeURL: serial.node,
			impersonateAddresses: [IMPERSONATED],
		});
		await vi.waitFor(() =>
			expect(serial.calls.filter((m) => m === 'eth_chainId')).toHaveLength(1),
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(serial.calls).not.toContain('hardhat_impersonateAccount');

		// The app's own request still gets the impersonated account.
		const accounts = (await provider.request({
			method: 'eth_requestAccounts',
		})) as string[];
		expect(accounts.map((a) => a.toLowerCase())).toContain(
			IMPERSONATED.toLowerCase(),
		);
	});

	it('a first connect (no wallet yet) does not impersonate again, nor wait for the node', async () => {
		// The wallet is created BY the connect, so its signing provider is new;
		// impersonation is node state, already done at load, and is not redone.
		const serial = createSerialNode();
		const {provider, walletManager} = createBurnerWalletProvider({
			nodeURL: serial.node,
			impersonateAddresses: [IMPERSONATED],
		});
		await vi.waitFor(() =>
			expect(serial.calls).toContain('hardhat_impersonateAccount'),
		);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const busy = serial.hold();
		const accounts = await within(
			provider.request({method: 'eth_requestAccounts'}) as Promise<string[]>,
			50,
		);
		expect(accounts).not.toBe('pending');
		expect((accounts as string[]).map((a) => a.toLowerCase())).toContain(
			IMPERSONATED.toLowerCase(),
		);
		serial.release();
		await busy;

		walletManager.importMnemonic(TEST_MNEMONIC);
		await provider.request({method: 'eth_accounts'});
		expect(
			serial.calls.filter((m) => m === 'hardhat_impersonateAccount'),
		).toHaveLength(1);
	});

	it('does nothing at load without impersonation', async () => {
		const serial = createSerialNode();
		createBurnerWalletProvider({nodeURL: serial.node});
		await vi.waitFor(() => expect(serial.calls).toContain('eth_chainId'));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(serial.calls).toEqual(['eth_chainId']);
	});
});

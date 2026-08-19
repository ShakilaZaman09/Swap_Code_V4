/**
 * Minimal Bitcoin-node interface used by the HTLC + Merkle helpers and scripts.
 * Both the real JSON-RPC client (BtcRpc) and the in-memory simulator
 * (BtcSimNode) satisfy this structurally, so they are interchangeable.
 */
export interface IBtcRpc {
  call<T = any>(method: string, params?: any[], useWallet?: boolean): Promise<T>;
  getBlockCount(): Promise<number>;
  getNewAddress(label?: string): Promise<string>;
  getBlockHash(height: number): Promise<string>;
  getBlock(hash: string, verbosity?: number): Promise<any>;
  getBlockHeader(hash: string, verbose?: boolean): Promise<any>;
  sendToAddress(addr: string, amount: number): Promise<string>;
  getRawTransaction(txid: string, verbose?: boolean, blockhash?: string): Promise<any>;
  decodeRawTransaction(hex: string): Promise<any>;
  sendRawTransaction(hex: string): Promise<string>;
  generateToAddress(n: number, addr: string): Promise<string[]>;
  getTransaction(txid: string): Promise<any>;
}

import axios from "axios";

export interface RpcConfig {
  url: string;       // e.g. http://127.0.0.1:18443
  user: string;
  pass: string;
  wallet?: string;   // optional wallet name (regtest)
}

/**
 * Tiny Bitcoin Core JSON-RPC client.
 * If `wallet` is set, wallet-scoped calls are routed to /wallet/<name>.
 */
export class BtcRpc {
  constructor(private cfg: RpcConfig) {}

  private endpoint(useWallet: boolean): string {
    if (useWallet && this.cfg.wallet) {
      return `${this.cfg.url}/wallet/${this.cfg.wallet}`;
    }
    return this.cfg.url;
  }

  async call<T = any>(method: string, params: any[] = [], useWallet = true): Promise<T> {
    const res = await axios.post(
      this.endpoint(useWallet),
      { jsonrpc: "1.0", id: "swap", method, params },
      {
        auth: { username: this.cfg.user, password: this.cfg.pass },
        headers: { "content-type": "text/plain" },
        validateStatus: () => true,
      }
    );
    if (res.data && res.data.error) {
      throw new Error(`RPC ${method} failed: ${JSON.stringify(res.data.error)}`);
    }
    if (res.status !== 200) {
      throw new Error(`RPC ${method} http ${res.status}: ${JSON.stringify(res.data)}`);
    }
    return res.data.result as T;
  }

  // ---- a few typed conveniences ----
  getBlockCount() { return this.call<number>("getblockcount", [], false); }
  getNewAddress(label = "") { return this.call<string>("getnewaddress", [label, "bech32"]); }
  getBlockHash(height: number) { return this.call<string>("getblockhash", [height], false); }
  getBlock(hash: string, verbosity = 1) { return this.call<any>("getblock", [hash, verbosity], false); }
  getBlockHeader(hash: string, verbose = false) { return this.call<any>("getblockheader", [hash, verbose], false); }
  sendToAddress(addr: string, amount: number) { return this.call<string>("sendtoaddress", [addr, amount]); }
  getRawTransaction(txid: string, verbose = false, blockhash?: string) {
    const params: any[] = blockhash ? [txid, verbose, blockhash] : [txid, verbose];
    return this.call<any>("getrawtransaction", params);
  }
  decodeRawTransaction(hex: string) { return this.call<any>("decoderawtransaction", [hex], false); }
  sendRawTransaction(hex: string) { return this.call<string>("sendrawtransaction", [hex]); }
  generateToAddress(n: number, addr: string) { return this.call<string[]>("generatetoaddress", [n, addr], false); }
  getTransaction(txid: string) { return this.call<any>("gettransaction", [txid]); }
}

import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import * as dotenv from "dotenv";

dotenv.config();

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.24",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
      // V4 uses EIP-1153 transient storage for the reentrancy guard.
      evmVersion: "cancun",
    },
  },
  networks: {
    // The in-process Hardhat network (used by `hardhat test`)
    hardhat: {
      hardfork: "cancun",
      // allow large blocks of test accounts, mining on demand
      mining: { auto: true },
      // A long adversarial campaign advances the EVM clock by years and can land two
      // blocks on the same second; without this the node aborts mid-run.
      allowBlocksWithSameTimestamp: true,
    },
    // The standalone node started by `npm run node` (used by the swap scripts)
    localhost: {
      url: "http://127.0.0.1:8546",
      // A level of 500+ concurrent swaps makes a single RPC (mining a block that holds
      // 500 transactions) exceed undici's 30 s default header timeout, which surfaces as
      // UND_ERR_HEADERS_TIMEOUT mid-sweep. The node is local; a generous ceiling here
      // only prevents a false failure, it does not mask a slow protocol.
      timeout: 1800000,
    },
  },
};

export default config;

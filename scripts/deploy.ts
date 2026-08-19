import { ethers } from "hardhat";
import * as fs from "fs";
import { DEPLOYMENTS_FILE, marginDelta } from "../src/config";

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log("Deploying with:", deployer.address);

  const BTCMirror = await ethers.getContractFactory("BTCMirror");
  const btcMirrorMinConf = Number(process.env.BTC_MIN_CONF || 3);
  const btcMirror = await BTCMirror.deploy(btcMirrorMinConf);
  await btcMirror.waitForDeployment();
  const btcMirrorAddr = await btcMirror.getAddress();
  console.log("BTCMirror          ->", btcMirrorAddr);

  const Swap = await ethers.getContractFactory("SwapStateMachineV2");
  const reorgWindow = Number(process.env.REORG_WINDOW || 3600);
  const swap = await Swap.deploy(btcMirrorAddr, marginDelta, reorgWindow);
  await swap.waitForDeployment();
  const swapAddr = await swap.getAddress();
  console.log("SwapStateMachineV2 ->", swapAddr, `(minMargin = ${marginDelta}s, reorgWindow = ${reorgWindow}s)`);

  const Verifier = await ethers.getContractFactory("EthLockVerifier");
  const verifier = await Verifier.deploy(swapAddr);
  await verifier.waitForDeployment();
  const verifierAddr = await verifier.getAddress();
  console.log("EthLockVerifier    ->", verifierAddr);

  const deployments = {
    network: "localhost",
    minMargin: marginDelta,
    reorgWindow,
    btcMirror: btcMirrorAddr,
    swapStateMachine: swapAddr,
    ethLockVerifier: verifierAddr,
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(DEPLOYMENTS_FILE, JSON.stringify(deployments, null, 2));
  console.log(`\nSaved -> ${DEPLOYMENTS_FILE}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

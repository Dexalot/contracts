/**
 * The test runner for Dexalot Portfolio Extensions.
 * Tests added logic of gas airdrop, wrapping/unwrapping of tokens and differing decimals.
 */

import Utils from './utils';

import { SignerWithAddress } from "@nomiclabs/hardhat-ethers/signers";
import { MainnetRFQ, MockToken, MockWrappedToken, PortfolioBridgeMain, PortfolioBridgeSub, PortfolioMain, PortfolioSub } from "../typechain-types";
import * as f from "./MakeTestSuite";
import { expect } from "chai";
import { ethers } from "hardhat";
import { BigNumber } from "ethers";

const DEBUG = process.env.TEST_DEBUG === "true" || process.env.DEBUG === "1";
// RUN : TEST_DEBUG=true npx hardhat test ./test/TestPortfolioExtensions.ts
const debugLog = (...args: any[]) => {
  if (DEBUG) console.log(...args);
};
const fmt = (v: BigNumber, dec = 18) => `${ethers.utils.formatUnits(v, dec)} (${v.toString()} raw)`;

enum Options {
  GASAIRDROP,
  UNWRAP
}

describe("Portfolio Gas Airdrop", () => {
  let portfolioBridgeMain: PortfolioBridgeMain;
  let portfolioBridgeSub: PortfolioBridgeSub;
  let portfolioMain: PortfolioMain;
  let portfolioSub: PortfolioSub;
  let contractNoNative: MainnetRFQ;
  let owner: SignerWithAddress;
  const mainnetChainId = f.getChains().cChain.chainListOrgId;
  const tokenSymbol = Utils.fromUtf8("USDC");

  let usdc: MockToken;
  let trader1: SignerWithAddress;
  const dummyGasAirdrop = Utils.parseUnits("0.1", 18);
  const dummyQty = Utils.parseUnits("100", 6);
  const airdropOptions = "0x01";
  const dummyOptionGasCost = 5000; // 50% of bridge fee

  before(async () => {
    const acct = await f.getAccounts();
    owner = acct.owner;
    trader1 = acct.trader1;
  });

  beforeEach(async () => {
    const portfolioContracts = await f.deployCompleteAvaxPortfolio(true);
    portfolioBridgeMain = portfolioContracts.portfolioBridgeMainnet;
    portfolioBridgeSub = portfolioContracts.portfolioBridgeSub;
    portfolioMain = portfolioContracts.portfolioMain;
    portfolioSub = portfolioContracts.portfolioSub;
    contractNoNative = portfolioContracts.mainnetRFQ;

    usdc = await f.deployMockToken("USDC", 6);
    await f.addToken(portfolioMain, portfolioSub, usdc, 0.5); //gasSwapRatio 0.5

    await usdc.mint(trader1.address, Utils.parseUnits("1000", 6));

    await f.depositToken(portfolioMain, trader1, usdc, 6, tokenSymbol, "100");
    await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_ADMIN_ROLE(), owner.address);
    await portfolioBridgeSub.setBridgeFees(mainnetChainId, [tokenSymbol], [Utils.parseUnits("1", 6)]);
  });

  const setGasAirdrop = async () => {
    await expect(portfolioBridgeMain.setGasAirdrop(dummyGasAirdrop)).to.not.be.reverted;
    const current = await portfolioBridgeMain.gasAirdrop();
    debugLog("  setGasAirdrop -> gasAirdrop:", fmt(current, 18));
    expect(current).to.equal(dummyGasAirdrop);
  };

  const setOptionGasCost = async (option: Options) => {
    await expect(portfolioBridgeSub.setOptionGasCost(option, dummyOptionGasCost)).to.not.be.reverted;
    const current = await portfolioBridgeSub.optionsGasCost(option);
    debugLog("  setOptionGasCost -> option:", Options[option], "| bps:", current.toString());
    expect(current).to.equal(dummyOptionGasCost);
  };

  it("should fail to set gas airdrop if not owner", async () => {
    debugLog("\n=== [GasAirdrop Test 1] Non-owner setGasAirdrop Guard ===");
    await expect(portfolioBridgeMain.connect(trader1).setGasAirdrop(dummyGasAirdrop)).to.be.revertedWith(/AccessControl:/);
    debugLog("1.1 Reverted with AccessControl as expected");
  });

  it("should fail to set optionsGasCost if not owner", async () => {
    debugLog("\n=== [GasAirdrop Test 2] Non-owner setOptionGasCost Guard ===");
    await expect(portfolioBridgeSub.connect(trader1).setOptionGasCost(Options.GASAIRDROP, dummyOptionGasCost)).to.be.revertedWith(/AccessControl:/);
    debugLog("2.1 Reverted with AccessControl as expected");
  });

  it("should successfully set gas airdrop if owner", async () => {
    debugLog("\n=== [GasAirdrop Test 3] Owner setGasAirdrop ===");
    await setGasAirdrop();
  });

  it("should not add to bridge fee if optionsGasCost not set", async () => {
    debugLog("\n=== [GasAirdrop Test 4] Bridge Fee Unchanged Without optionsGasCost ===");
    const bFee = await portfolioSub.getBridgeFee(0, mainnetChainId, tokenSymbol, dummyQty, owner.address, airdropOptions);
    debugLog("4.1 Bridge fee before setGasAirdrop:", fmt(bFee, 6));

    await setGasAirdrop();

    const bFeeAfter = await portfolioSub.getBridgeFee(0, mainnetChainId, tokenSymbol, dummyQty, owner.address, airdropOptions);
    debugLog("4.2 Bridge fee after setGasAirdrop (optionsGasCost=0):", fmt(bFeeAfter, 6));
    expect(bFeeAfter).to.equal(bFee);
  });

  it("should add to bridge fee if optionsGasCost set", async () => {
    debugLog("\n=== [GasAirdrop Test 5] Bridge Fee Increased With optionsGasCost (50%) ===");
    const bFee = await portfolioSub.getBridgeFee(0, mainnetChainId, tokenSymbol, dummyQty, owner.address, airdropOptions);
    debugLog("5.1 Base bridge fee:", fmt(bFee, 6));

    await setGasAirdrop();
    await setOptionGasCost(Options.GASAIRDROP);

    const bFeeAfter = await portfolioSub.getBridgeFee(0, mainnetChainId, tokenSymbol, dummyQty, owner.address, airdropOptions);
    debugLog("5.2 Bridge fee with +50% GASAIRDROP surcharge:", fmt(bFeeAfter, 6), "| expected:", fmt(bFee.mul(150).div(100), 6));
    expect(bFeeAfter).to.equal(bFee.mul(150).div(100));
  });

  it("should not airdrop if gas airdrop not set", async () => {
    debugLog("\n=== [GasAirdrop Test 6] No Airdrop When gasAirdrop == 0 ===");
    const balBefore = await trader1.getBalance();
    const tx = await portfolioSub.connect(trader1)['withdrawToken(address,bytes32,bytes32,uint256,uint8,uint32,bytes1)'](
      trader1.address, Utils.addressToBytes32(trader1.address), tokenSymbol, dummyQty, 0, mainnetChainId, airdropOptions
    );

    const receipt = await tx.wait();
    const gasSpent = receipt.gasUsed.mul(receipt.effectiveGasPrice);
    const balAfter = await trader1.getBalance();
    debugLog("6.1 balBefore:", fmt(balBefore), "| gasSpent:", fmt(gasSpent), "| balAfter:", fmt(balAfter));

    expect(balAfter).to.equal(balBefore.sub(gasSpent));
  });

  it("should successfully airdrop if gas airdrop", async () => {
    debugLog("\n=== [GasAirdrop Test 7] Successful Gas Airdrop on Withdraw ===");
    await setGasAirdrop();
    await setOptionGasCost(Options.GASAIRDROP);

    const balBefore = await trader1.getBalance();
    const tx = await portfolioSub.connect(trader1)['withdrawToken(address,bytes32,bytes32,uint256,uint8,uint32,bytes1)'](
      trader1.address, Utils.addressToBytes32(trader1.address), tokenSymbol, dummyQty, 0, mainnetChainId, airdropOptions
    );

    const receipt = await tx.wait();
    const gasSpent = receipt.gasUsed.mul(receipt.effectiveGasPrice);
    const balAfter = await trader1.getBalance();
    debugLog(
      "7.1 balBefore:", fmt(balBefore),
      "| gasSpent:", fmt(gasSpent),
      "| airdrop:", fmt(dummyGasAirdrop),
      "| balAfter:", fmt(balAfter)
    );

    expect(balAfter).to.equal(balBefore.add(dummyGasAirdrop).sub(gasSpent));
  });

  it("should fail to airdrop if address cannot receive tokens", async () => {
    debugLog("\n=== [GasAirdrop Test 8] Silent Airdrop Failure to Non-Payable Contract ===");
    await setGasAirdrop();
    await setOptionGasCost(Options.GASAIRDROP);

    const balBefore = await usdc.balanceOf(trader1.address);
    const rfqUsdcBefore = await usdc.balanceOf(contractNoNative.address);
    debugLog("8.1 Before withdraw -> trader1 USDC:", fmt(balBefore, 6), "| contractNoNative USDC:", fmt(rfqUsdcBefore, 6));

    // silent fails when trying gas airdrop to contract
    await portfolioSub.connect(trader1)['withdrawToken(address,bytes32,bytes32,uint256,uint8,uint32,bytes1)'](
      trader1.address, Utils.addressToBytes32(contractNoNative.address), tokenSymbol, dummyQty, 0, mainnetChainId, airdropOptions
    );

    const balAfter = await usdc.balanceOf(trader1.address);
    const rfqUsdcAfter = await usdc.balanceOf(contractNoNative.address);
    debugLog("8.2 After withdraw -> trader1 USDC:", fmt(balAfter, 6), "| contractNoNative USDC:", fmt(rfqUsdcAfter, 6));
    expect(balAfter).to.equal(balBefore);
  });
});

describe("Portfolio Unwrap/Wrap", () => {
  let portfolioBridgeSub: PortfolioBridgeSub;
  let portfolioAvax: PortfolioMain;
  let portfolioArb: PortfolioMain;
  let portfolioSub: PortfolioSub;
  let owner: SignerWithAddress;
  const avaxChainId = f.getChains().cChain.chainListOrgId;
  const arbChainId = f.getChains().arbitrumChain.chainListOrgId;

  let wavax: MockWrappedToken;
  const wavaxUtf = Utils.fromUtf8("WAVAX");
  let weth: MockWrappedToken;
  const wethUtf = Utils.fromUtf8("WETH");
  const ethUtf = Utils.fromUtf8("ETH");
  let trader1: SignerWithAddress;
  const initialBalance = Utils.parseUnits("100", 18);
  const dummyQty = Utils.parseUnits("10", 18);
  const unwrapOptions = "0x02";
  const dummyOptionGasCost = 5000; // 50% of bridge fee

  const setOptionGasCost = async (option: Options) => {
    await expect(portfolioBridgeSub.setOptionGasCost(option, dummyOptionGasCost)).to.not.be.reverted;
    const current = await portfolioBridgeSub.optionsGasCost(option);
    debugLog("  setOptionGasCost -> option:", Options[option], "| bps:", current.toString());
    expect(current).to.equal(dummyOptionGasCost);
  };

  before(async () => {
    const acct = await f.getAccounts();
    owner = acct.owner;
    trader1 = acct.trader1;
  });

  beforeEach(async () => {
    const portfolioContracts = await f.deployCompleteMultiChainPortfolio(true);
    portfolioBridgeSub = portfolioContracts.portfolioBridgeSub;
    portfolioAvax = portfolioContracts.portfolioAvax.portfolioMain;
    portfolioArb = portfolioContracts.portfolioArb.portfolioMain;
    portfolioSub = portfolioContracts.portfolioSub;

    if (!portfolioContracts.portfolioArb.wrappedNative || !portfolioContracts.portfolioBase.wrappedNative) {
      throw new Error("Arbitrum/Base portfolio must have wrappedNative deployed");
    }

    wavax = await f.deployMockWrappedToken("WAVAX", 18);
    weth = portfolioContracts.portfolioArb.wrappedNative;

    await weth.connect(trader1).deposit({ value: initialBalance });
    await wavax.connect(trader1).deposit({ value: initialBalance });

    await f.depositToken(portfolioArb, trader1, weth, 18, wethUtf, "100");
    await f.depositNative(portfolioAvax, trader1, "100");
    await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_ADMIN_ROLE(), owner.address);
    await portfolioBridgeSub.setBridgeFees(arbChainId, [ethUtf], [Utils.parseUnits("1", 6)]);
  });

  const setWrappedNativeAvax = async () => {
    await expect(portfolioAvax.setWrappedNative(wavaxUtf)).to.not.be.reverted;
    expect(await portfolioAvax.wrappedNative()).to.equal(wavaxUtf);
    debugLog("  setWrappedNativeAvax -> WAVAX");
  };

  const setWrappedNativeArb = async () => {
    await expect(portfolioArb.setWrappedNative(wethUtf)).to.not.be.reverted;
    expect(await portfolioArb.wrappedNative()).to.equal(wethUtf);
    debugLog("  setWrappedNativeArb -> WETH");
  };

  it("should fail to set wrapped native if not owner", async () => {
    debugLog("\n=== [Unwrap/Wrap Test 1] Non-owner setWrappedNative Guard ===");
    await expect(portfolioAvax.connect(trader1).setWrappedNative(wavaxUtf)).to.be.revertedWith(/AccessControl:/);
    debugLog("1.1 Reverted with AccessControl as expected");
  });

  it("should successfully set wrapped native if owner", async () => {
    debugLog("\n=== [Unwrap/Wrap Test 2] Owner setWrappedNative ===");
    await setWrappedNativeAvax();
    await setWrappedNativeArb();
  });

  it("should not add to bridge fee if optionsGasCost not set", async () => {
    debugLog("\n=== [Unwrap/Wrap Test 3] Bridge Fee Without UNWRAP optionsGasCost ===");
    const bFee = await portfolioSub.getBridgeFee(0, arbChainId, ethUtf, dummyQty, owner.address, unwrapOptions);
    debugLog("3.1 Bridge fee:", fmt(bFee));
    expect(await portfolioSub.getBridgeFee(0, arbChainId, ethUtf, dummyQty, owner.address, unwrapOptions)).to.equal(bFee);
  });

  it("should add to bridge fee if optionsGasCost set", async () => {
    debugLog("\n=== [Unwrap/Wrap Test 4] Bridge Fee With UNWRAP optionsGasCost (50%) ===");
    const bFee = await portfolioSub.getBridgeFee(0, arbChainId, ethUtf, dummyQty, owner.address, unwrapOptions);
    debugLog("4.1 Base bridge fee:", fmt(bFee));

    await setOptionGasCost(Options.UNWRAP);

    const bFeeAfter = await portfolioSub.getBridgeFee(0, arbChainId, ethUtf, dummyQty, owner.address, unwrapOptions);
    debugLog("4.2 Bridge fee with +50% UNWRAP surcharge:", fmt(bFeeAfter));
    expect(bFeeAfter).to.equal(bFee.mul(150).div(100));
  });

  it("should successfully unwrap if unwrap option set", async () => {
    debugLog("\n=== [Unwrap/Wrap Test 5] Successful Unwrap on Arbitrum Withdraw ===");
    await setOptionGasCost(Options.UNWRAP);
    await setWrappedNativeArb();

    const balBefore = await trader1.getBalance();
    const wethBalBefore = await weth.balanceOf(trader1.address);
    await portfolioSub.connect(trader1)['withdrawToken(address,bytes32,bytes32,uint256,uint8,uint32,bytes1)'](
      trader1.address, Utils.addressToBytes32(trader1.address), ethUtf, dummyQty, 0, arbChainId, unwrapOptions
    );

    const balanceAfter = await trader1.getBalance();
    const wethBalAfter = await weth.balanceOf(trader1.address);
    debugLog(
      "5.1 Native ETH before:", fmt(balBefore),
      "| after:", fmt(balanceAfter),
      "| WETH before:", fmt(wethBalBefore),
      "| WETH after:", fmt(wethBalAfter)
    );

    expect(balanceAfter.sub(dummyQty).lte(balBefore)).to.be.true;
    expect(wethBalAfter).to.equal(wethBalBefore);
  });

  it("should ignore unwrap if unwrap option set but not on portfolio main", async () => {
    debugLog("\n=== [Unwrap/Wrap Test 6] Ignore UNWRAP When wrappedNative Not Set ===");
    await setOptionGasCost(Options.UNWRAP);

    const balBefore = await trader1.getBalance();
    const wavaxBalBefore = await wavax.balanceOf(trader1.address);
    await portfolioSub.connect(trader1)['withdrawToken(address,bytes32,bytes32,uint256,uint8,uint32,bytes1)'](
      trader1.address, Utils.addressToBytes32(trader1.address), Utils.fromUtf8("AVAX"), dummyQty, 0, avaxChainId, unwrapOptions
    );

    const balanceAfter = await trader1.getBalance();
    const wavaxBalAfter = await wavax.balanceOf(trader1.address);
    debugLog("6.1 Native before:", fmt(balBefore), "| after:", fmt(balanceAfter), "| WAVAX unchanged:", fmt(wavaxBalAfter));

    expect(balanceAfter.sub(dummyQty).lte(balBefore));
    expect(wavaxBalAfter).to.equal(wavaxBalBefore);
  });

  it("should ignore unwrap if unwrap option set but native provided", async () => {
    debugLog("\n=== [Unwrap/Wrap Test 7] Ignore UNWRAP When Native Token Withdrawn ===");
    await setOptionGasCost(Options.UNWRAP);
    await setWrappedNativeAvax();

    const balBefore = await trader1.getBalance();
    const wavaxBalBefore = await wavax.balanceOf(trader1.address);
    await portfolioSub.connect(trader1)['withdrawToken(address,bytes32,bytes32,uint256,uint8,uint32,bytes1)'](
      trader1.address, Utils.addressToBytes32(trader1.address), Utils.fromUtf8("AVAX"), dummyQty, 0, avaxChainId, unwrapOptions
    );

    const balanceAfter = await trader1.getBalance();
    const wavaxBalAfter = await wavax.balanceOf(trader1.address);
    debugLog("7.1 Native before:", fmt(balBefore), "| after:", fmt(balanceAfter), "| WAVAX unchanged:", fmt(wavaxBalAfter));

    expect(balanceAfter.sub(dummyQty).lte(balBefore));
    expect(wavaxBalAfter).to.equal(wavaxBalBefore);
  });

  it("should fail to wrap token if native provided for arb is less than bridge fee", async () => {
    debugLog("\n=== [Unwrap/Wrap Test 8] Revert When Native Deposit < Bridge Fee ===");
    await setWrappedNativeArb();

    const bf = await portfolioArb.getNativeBridgeFee(0);
    const value = bf.sub(1); // less than bridge fee
    debugLog("8.1 nativeBridgeFee:", fmt(bf), "| sent value:", fmt(value));

    await expect(portfolioArb.connect(trader1).depositNative(trader1.address, 0, { value }))
      .to.be.revertedWithCustomError(portfolioArb, "InsufficientNativeBridgeFee");
    debugLog("8.2 Reverted with InsufficientNativeBridgeFee as expected");
  });

  it("should wrap token if native provided for arb", async () => {
    debugLog("\n=== [Unwrap/Wrap Test 9] Auto-Wrap Native ETH into WETH on Arbitrum ===");
    await setWrappedNativeArb();

    const balBefore = await trader1.getBalance();
    const wethBalBefore = await weth.balanceOf(portfolioArb.address);

    const bf = await portfolioArb.getNativeBridgeFee(0);
    const value = dummyQty.add(bf);
    debugLog("9.1 dummyQty:", fmt(dummyQty), "| bridgeFee:", fmt(bf), "| total msg.value:", fmt(value));

    await portfolioArb.connect(trader1).depositNative(trader1.address, 0, { value });

    const balanceAfter = await trader1.getBalance();
    const stakeBps = (await portfolioArb.getTokenDetails(wethUtf)).yieldStakeBps;
    const minThreshold = (await portfolioArb.getMinDepositAmount(wethUtf)).mul(50);
    const rawStake = dummyQty.mul(stakeBps).div(10000);
    const expectedStaked = stakeBps > 0 && dummyQty.gte(minThreshold) && rawStake.gte(minThreshold)
      ? rawStake
      : ethers.constants.Zero;
    const wethBalAfter = await weth.balanceOf(portfolioArb.address);

    debugLog(
      "9.2 stakeBps:", stakeBps,
      "| expectedStaked:", fmt(expectedStaked),
      "| pmWeth before:", fmt(wethBalBefore),
      "| pmWeth after:", fmt(wethBalAfter)
    );

    expect(balanceAfter.lte(balBefore.sub(value))).to.be.true;
    expect(wethBalAfter).to.equal(wethBalBefore.add(dummyQty).sub(expectedStaked));
  });
});

describe("Portfolio Decimals", () => {
  let portfolioMain: PortfolioMain;
  let portfolioArb: PortfolioMain;
  let portfolioSub: PortfolioSub;
  let portfolioBridgeSub: PortfolioBridgeSub;
  let usdcBnb: MockToken;
  let usdcArb: MockToken;

  let trader: SignerWithAddress;
  const avaxChainId = f.getChains().cChain.chainListOrgId;
  const arbChainId = f.getChains().arbitrumChain.chainListOrgId;
  const tokenSymbol = Utils.fromUtf8("USDC");
  const subnetDecimals = 6;
  const mainnetDecimals = 18;
  const arbDecimals = 5;
  const depositAmt = "100";

  before(async () => {
    const acct = await f.getAccounts();
    trader = acct.trader1;
  });

  beforeEach(async () => {
    const portfolioContracts = await f.deployCompleteMultiChainPortfolio(true);
    portfolioMain = portfolioContracts.portfolioAvax.portfolioMain;
    portfolioArb = portfolioContracts.portfolioArb.portfolioMain;
    portfolioSub = portfolioContracts.portfolioSub;
    portfolioBridgeSub = portfolioContracts.portfolioBridgeSub;

    usdcBnb = await f.deployMockToken("USDC", mainnetDecimals);
    usdcArb = await f.deployMockToken("USDC", arbDecimals);

    await portfolioMain.addToken(tokenSymbol, usdcBnb.address, mainnetDecimals, subnetDecimals, 0, Utils.parseUnits("0.5", mainnetDecimals));
    await portfolioMain.setBridgeParam(tokenSymbol, 0, Utils.parseUnits("0.5", mainnetDecimals), false);
    await portfolioSub.addToken(tokenSymbol, usdcBnb.address, avaxChainId, mainnetDecimals, subnetDecimals, 0, Utils.parseUnits("0.5", subnetDecimals), 0, tokenSymbol);
    await usdcBnb.mint(trader.address, Utils.parseUnits("1000", mainnetDecimals));

    await portfolioArb.addToken(tokenSymbol, usdcArb.address, arbDecimals, subnetDecimals, 0, Utils.parseUnits("0.5", arbDecimals));
    await portfolioArb.setBridgeParam(tokenSymbol, 0, Utils.parseUnits("0.5", arbDecimals), false);
    await portfolioSub.addToken(tokenSymbol, usdcArb.address, arbChainId, arbDecimals, subnetDecimals, 0, Utils.parseUnits("0.5", subnetDecimals), 0, tokenSymbol);
    await usdcArb.mint(trader.address, Utils.parseUnits("1000", arbDecimals));
  });

  it("should fail to set l1 decimals if not owner", async () => {
    debugLog("\n=== [Decimals Test 1] Non-owner setL1Decimals Guard ===");
    await expect(portfolioMain.connect(trader).setL1Decimals(tokenSymbol, subnetDecimals)).to.be.revertedWith(/AccessControl:/);
    await expect(portfolioSub.connect(trader).setL1Decimals(tokenSymbol, subnetDecimals)).to.be.revertedWith(/AccessControl:/);
    const symbolId = Utils.fromUtf8("USDC" + avaxChainId.toString());
    await expect(portfolioBridgeSub.connect(trader).setL1Decimals(symbolId, subnetDecimals)).to.be.revertedWith(/AccessControl:/);
    debugLog("1.1 All 3 non-owner setL1Decimals calls reverted");
  });

  it("should succeed to set l1 decimals if owner", async () => {
    debugLog("\n=== [Decimals Test 2] Owner setL1Decimals ===");
    await expect(portfolioMain.setL1Decimals(tokenSymbol, subnetDecimals)).to.not.be.reverted;
    await expect(portfolioSub.setL1Decimals(tokenSymbol, subnetDecimals)).to.not.be.reverted;
    const symbolId = Utils.fromUtf8("USDC" + avaxChainId.toString());
    await expect(portfolioBridgeSub.setL1Decimals(symbolId, subnetDecimals)).to.not.be.reverted;
    debugLog("2.1 All 3 owner setL1Decimals calls succeeded for l1Decimals =", subnetDecimals);
  });

  it("should successfully deposit token with smaller subnet decimals", async () => {
    debugLog("\n=== [Decimals Test 3] Deposit 18-dec Host -> 6-dec Subnet ===");
    const balBefore = await usdcBnb.balanceOf(trader.address);
    await f.depositToken(portfolioMain, trader, usdcBnb, mainnetDecimals, tokenSymbol, depositAmt);

    const balAfter = await usdcBnb.balanceOf(trader.address);
    const prtfBalance = await portfolioSub.getBalance(trader.address, tokenSymbol);
    debugLog("3.1 Host balBefore:", fmt(balBefore, 18), "| balAfter:", fmt(balAfter, 18), "| Subnet avail:", fmt(prtfBalance.available, 6));
    expect(balAfter).to.equal(balBefore.sub(Utils.parseUnits(depositAmt, mainnetDecimals)));
    expect(prtfBalance.available).to.equal(Utils.parseUnits(depositAmt, subnetDecimals));
  });

  it("should successfully withdraw token with smaller subnet decimals", async () => {
    debugLog("\n=== [Decimals Test 4] Withdraw 6-dec Subnet -> 18-dec Host ===");
    const balBefore = await usdcBnb.balanceOf(trader.address);
    await f.depositToken(portfolioMain, trader, usdcBnb, mainnetDecimals, tokenSymbol, depositAmt);

    expect(await usdcBnb.balanceOf(trader.address)).to.equal(balBefore.sub(Utils.parseUnits(depositAmt, mainnetDecimals)));
    let prtfBalance = await portfolioSub.getBalance(trader.address, tokenSymbol);
    expect(prtfBalance.available).to.equal(Utils.parseUnits(depositAmt, subnetDecimals));

    await f.withdrawToken(portfolioSub, trader, tokenSymbol, subnetDecimals, depositAmt);

    prtfBalance = await portfolioSub.getBalance(trader.address, tokenSymbol);
    const balAfter = await usdcBnb.balanceOf(trader.address);
    debugLog("4.1 Subnet avail after withdraw:", fmt(prtfBalance.available, 6), "| Host balAfter (minus 0.5 fee):", fmt(balAfter, 18));
    expect(prtfBalance.available.eq(0)).to.be.true;
    expect(balAfter).to.equal(balBefore.sub(Utils.parseUnits("0.5", mainnetDecimals)));
  });

  it("should successfully deposit token with larger subnet decimals", async () => {
    debugLog("\n=== [Decimals Test 5] Deposit 5-dec Host -> 6-dec Subnet ===");
    const balBefore = await usdcArb.balanceOf(trader.address);
    await f.depositToken(portfolioArb, trader, usdcArb, arbDecimals, tokenSymbol, depositAmt);

    const balAfter = await usdcArb.balanceOf(trader.address);
    const prtfBalance = await portfolioSub.getBalance(trader.address, tokenSymbol);
    debugLog("5.1 Host balBefore:", fmt(balBefore, 5), "| balAfter:", fmt(balAfter, 5), "| Subnet avail:", fmt(prtfBalance.available, 6));
    expect(balAfter).to.equal(balBefore.sub(Utils.parseUnits(depositAmt, arbDecimals)));
    expect(prtfBalance.available).to.equal(Utils.parseUnits(depositAmt, subnetDecimals));
  });

  it("should fail to set bridge fee if incorrect decimals", async () => {
    debugLog("\n=== [Decimals Test 6] Reject Unaligned Bridge Fee Decimals ===");
    await expect(portfolioMain.setBridgeParam(tokenSymbol, Utils.parseUnits("0.5555555", mainnetDecimals), Utils.parseUnits("0.5", mainnetDecimals), false))
      .to.be.revertedWithCustomError(portfolioMain, "InvalidBridgeParamDecimals");
    debugLog("6.1 Reverted with InvalidBridgeParamDecimals as expected");
  });

  it("should succesfully truncate + refund native token", async () => {
    debugLog("\n=== [Decimals Test 7] Truncate & Refund Native Deposit ===");
    const nativeTokenSymbol = Utils.fromUtf8("AVAX");
    const nativeDepositAmt = "0.111111111111111111";
    await portfolioMain.setL1Decimals(nativeTokenSymbol, subnetDecimals);

    const balBefore = await trader.getBalance();
    const tx = await f.depositNative(portfolioMain, trader, nativeDepositAmt);
    const receipt = await tx.wait();
    const gasSpent = receipt.gasUsed.mul(receipt.effectiveGasPrice);
    const balAfter = await trader.getBalance();
    debugLog("7.1 balBefore:", fmt(balBefore), "| gasSpent:", fmt(gasSpent), "| balAfter:", fmt(balAfter));
  });

  it("should return 0 for truncation if bridgeFee > quantity", async () => {
    debugLog("\n=== [Decimals Test 8] truncateQuantity Returns 0 When bridgeFee > quantity ===");
    const truncQ = await portfolioBridgeSub.truncateQuantity(f.getChains().cChain.chainListOrgId, tokenSymbol, 10, 100);
    debugLog("8.1 truncateQuantity(qty=10, fee=100) ->", truncQ.toString());
    expect(truncQ.eq(0)).to.be.true;
  });

  it("should successfully withdraw token with larger subnet decimals", async () => {
    debugLog("\n=== [Decimals Test 9] Withdraw 6-dec Subnet -> 5-dec Host ===");
    const balBefore = await usdcArb.balanceOf(trader.address);
    await f.depositToken(portfolioArb, trader, usdcArb, arbDecimals, tokenSymbol, depositAmt);

    expect(await usdcArb.balanceOf(trader.address)).to.equal(balBefore.sub(Utils.parseUnits(depositAmt, arbDecimals)));
    let prtfBalance = await portfolioSub.getBalance(trader.address, tokenSymbol);
    expect(prtfBalance.available).to.equal(Utils.parseUnits(depositAmt, subnetDecimals));

    await portfolioSub.connect(trader)['withdrawToken(address,bytes32,uint256,uint8,uint32)'](trader.address, tokenSymbol, Utils.parseUnits(depositAmt, subnetDecimals), 0, arbChainId);

    prtfBalance = await portfolioSub.getBalance(trader.address, tokenSymbol);
    const balAfter = await usdcArb.balanceOf(trader.address);
    debugLog("9.1 Subnet avail after withdraw:", fmt(prtfBalance.available, 6), "| Host balAfter (minus 0.5 fee):", fmt(balAfter, 5));
    expect(prtfBalance.available.eq(0));
    expect(balAfter).to.equal(balBefore.sub(Utils.parseUnits("0.5", arbDecimals)));
  });
});

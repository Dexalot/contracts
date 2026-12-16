/**
 * The test runner for Dexalot UtilsLibrary contract
 */

import Utils from './utils';
import BN from 'bignumber.js';
import type {
	UtilsLibraryMock,
	UtilsLibraryMock__factory,
	MockToken,
} from '../typechain-types';

import { expect } from "chai";
import { ethers } from "hardhat";
import { BigNumber } from 'ethers';

const DEBUG = process.env.TEST_DEBUG === "true" || process.env.DEBUG === "1";
// RUN : TEST_DEBUG=true npx hardhat test ./test/TestUtilsLibrary.ts
const debugLog = (...args: any[]) => {
	if (DEBUG) console.log(...args);
};

describe("UtilsLibrary via UtilsLibraryMock", function () {
	let utilsLibraryMock: UtilsLibraryMock;

	before(async function () {
		const factory = (await ethers.getContractFactory("UtilsLibraryMock")) as UtilsLibraryMock__factory;
		utilsLibraryMock = await factory.deploy();
	});

	it('Should return isdecimalsOk correctly', async () => {
		expect(await utilsLibraryMock.decimalsOk(Utils.parseUnits("1.23", 18), 18, 2)).to.be.true;
		expect(await utilsLibraryMock.decimalsOk(Utils.parseUnits("1.234", 18), 18, 2)).to.be.false;
		debugLog("[Utils Test 1] decimalsOk verified");
	});

	it('Should return getRemainingQuantity() correctly', async () => {
		expect(await utilsLibraryMock.getRemainingQuantity(
			Utils.parseUnits("1.23", 18), Utils.parseUnits("1.13", 18))
		).to.be.equal(Utils.parseUnits("0.1", 18));
		debugLog("[Utils Test 2] getRemainingQuantity verified");
	});

	it('Should return getOutgoingDetails() and getQuoteAmount() correctly', async () => {
		const baseSym = Utils.fromUtf8("AVAX");
		const quoteSym = Utils.fromUtf8("USDC");
		const price = Utils.parseUnits("25.5", 6);
		const quantity = Utils.parseUnits("2", 18);
		const expectedQuoteAmount = Utils.parseUnits("51", 6);

		expect(await utilsLibraryMock.getQuoteAmount(18, price, quantity)).to.be.equal(expectedQuoteAmount);

		// Side.BUY = 0 -> outgoing is quoteSymbol with quoteAmount
		const [buySym, buyAmt] = await utilsLibraryMock.getOutgoingDetails(0, quoteSym, baseSym, 18, price, quantity);
		expect(buySym).to.be.equal(quoteSym);
		expect(buyAmt).to.be.equal(expectedQuoteAmount);

		// Side.SELL = 1 -> outgoing is baseSymbol with quantity
		const [sellSym, sellAmt] = await utilsLibraryMock.getOutgoingDetails(1, quoteSym, baseSym, 18, price, quantity);
		expect(sellSym).to.be.equal(baseSym);
		expect(sellAmt).to.be.equal(quantity);
		debugLog("[Utils Test 3] getOutgoingDetails & getQuoteAmount verified");
	});

	it('Should return uint256ToAddress() addressToUint256() correctly', async () => {
		expect(await utilsLibraryMock.uint256ToAddress(0)).to.be.equal(ethers.constants.AddressZero);

		const addrAsUint = await utilsLibraryMock.addressToUint256("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
		expect(await utilsLibraryMock.uint256ToAddress(addrAsUint)).to.be.equal("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
		debugLog("[Utils Test 4] uint256ToAddress & addressToUint256 verified");
	});

	it('Should return addressToBytes32() and bytes32ToAddress() correctly', async () => {
		const addr = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
		const asBytes32 = await utilsLibraryMock.addressToBytes32(addr);
		expect(asBytes32).to.be.equal("0x000000000000000000000000f39fd6e51aad88f6f4ce6ab8827279cfffb92266");
		expect(await utilsLibraryMock.bytes32ToAddress(asBytes32)).to.be.equal(addr);
		expect(await utilsLibraryMock.bytes32ToAddress(ethers.constants.HashZero)).to.be.equal(ethers.constants.AddressZero);
		debugLog("[Utils Test 5] addressToBytes32 & bytes32ToAddress verified");
	});

	it('Should return canCancel() correctly', async () => {
		// quantityFilled < _quantity
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("100", 18), Utils.parseUnits("10", 18), 0)).to.be.true;
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("100", 18), Utils.parseUnits("10", 18), 1)).to.be.false;
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("100", 18), Utils.parseUnits("10", 18), 2)).to.be.true;
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("100", 18), Utils.parseUnits("10", 18), 3)).to.be.false;
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("100", 18), Utils.parseUnits("10", 18), 4)).to.be.false;
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("100", 18), Utils.parseUnits("10", 18), 5)).to.be.false;
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("100", 18), Utils.parseUnits("10", 18), 6)).to.be.false;
		// quantityFilled > _quantity
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("10", 18), Utils.parseUnits("108", 18), 0)).to.be.false;
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("10", 18), Utils.parseUnits("108", 18), 1)).to.be.false;
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("10", 18), Utils.parseUnits("108", 18), 2)).to.be.false;
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("10", 18), Utils.parseUnits("108", 18), 3)).to.be.false;
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("10", 18), Utils.parseUnits("108", 18), 4)).to.be.false;
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("10", 18), Utils.parseUnits("180", 18), 5)).to.be.false;
		expect(await utilsLibraryMock.canCancel(Utils.parseUnits("10", 18), Utils.parseUnits("180", 18), 6)).to.be.false;
		debugLog("[Utils Test 6] canCancel verified");
	});

	it('Should return floor() correctly', async () => {
		// 1.634 USDT - token decimals 6, displayDecimals = 3
		expect(await utilsLibraryMock.floor(Utils.parseUnits("1.634", 6), 3)).to.be.equal(Utils.parseUnits("1.634", 6));
		expect(await utilsLibraryMock.floor(Utils.parseUnits("1.634", 6), 4)).to.be.equal(Utils.parseUnits("1.630", 6));
		expect(await utilsLibraryMock.floor(Utils.parseUnits("1.634", 6), 5)).to.be.equal(Utils.parseUnits("1.600", 6));
		expect(await utilsLibraryMock.floor(Utils.parseUnits("1.634", 6), 6)).to.be.equal(Utils.parseUnits("1.000", 6));
		// 1.63 AVAX - token decimals 18, displayDecimals = 2
		expect(await utilsLibraryMock.floor(Utils.parseUnits("1.63", 18), 16)).to.be.equal(Utils.parseUnits("1.63", 18));
		expect(await utilsLibraryMock.floor(Utils.parseUnits("1.63", 18), 17)).to.be.equal(Utils.parseUnits("1.60", 18));
		expect(await utilsLibraryMock.floor(Utils.parseUnits("1.63", 18), 18)).to.be.equal(Utils.parseUnits("1.00", 18));
		// 1.634 AVAX - token decimals 18, displayDecimals = 3
		expect(await utilsLibraryMock.floor(Utils.parseUnits("1.634", 18), 15)).to.be.equal(Utils.parseUnits("1.634", 18));
		expect(await utilsLibraryMock.floor(Utils.parseUnits("1.634", 18), 16)).to.be.equal(Utils.parseUnits("1.630", 18));
		expect(await utilsLibraryMock.floor(Utils.parseUnits("1.634", 18), 17)).to.be.equal(Utils.parseUnits("1.600", 18));
		expect(await utilsLibraryMock.floor(Utils.parseUnits("1.634", 18), 18)).to.be.equal(Utils.parseUnits("1.000", 18));
		debugLog("[Utils Test 7] floor verified");
	});

	it('Should return getFee() correctly (including 0 amount and 0 rate edge cases)', async () => {
		// 0 rate returns 0 fee
		expect(await utilsLibraryMock.getFee(Utils.parseUnits("100", 6), 0)).to.be.equal(0);

		// 0 amount with positive rate returns 0 fee (covers false branch of `fee == 0 && _amount >= 1`)
		expect(await utilsLibraryMock.getFee(0, 100)).to.be.equal(0);

		// USDC 10bps rate on 100 = 0.1
		expect(await utilsLibraryMock.getFee(Utils.parseUnits("100", 6), 100)).to.be.equal(Utils.parseUnits("0.1", 6));

		const td = 6;
		let bps = 12;
		let amount = 5;
		let calculatedFee = BN(amount).times(bps).div(10000);
		expect(await utilsLibraryMock.getFee(Utils.parseUnits(amount.toString(), td), bps * 10)).to.be.equal(Utils.parseUnits(calculatedFee.toString(), 6));

		bps = 10;
		amount = 1;
		calculatedFee = BN(amount).times(bps).div(10000);
		expect(await utilsLibraryMock.getFee(Utils.parseUnits(amount.toString(), td), bps * 10)).to.be.equal(Utils.parseUnits(calculatedFee.toString(), 6));

		bps = 0.5;
		amount = 1;
		calculatedFee = BN(amount).times(bps).div(10000);
		expect(await utilsLibraryMock.getFee(Utils.parseUnits(amount.toString(), td), bps * 10)).to.be.equal(Utils.parseUnits(calculatedFee.toString(), 6));

		// Minimum 1 atomic unit guard when fee truncates to 0 for amount >= 1
		amount = 0.0005;
		calculatedFee = BN(amount).times(bps).div(10000).dp(6, BN.ROUND_UP);
		expect(await utilsLibraryMock.getFee(Utils.parseUnits(amount.toString(), td), bps * 10)).to.be.equal(Utils.parseUnits(calculatedFee.toString(), 6));
		debugLog("[Utils Test 8] getFee verified");
	});

	it('Should return min() and max() correctly', async () => {
		expect(await utilsLibraryMock.min(Utils.parseUnits("100", 18), Utils.parseUnits("10", 18))).to.be.equal(Utils.parseUnits("10", 18));
		expect(await utilsLibraryMock.min(Utils.parseUnits("10", 18), Utils.parseUnits("100", 18))).to.be.equal(Utils.parseUnits("10", 18));
		expect(await utilsLibraryMock.max(Utils.parseUnits("100", 18), Utils.parseUnits("10", 18))).to.be.equal(Utils.parseUnits("100", 18));
		expect(await utilsLibraryMock.max(Utils.parseUnits("10", 18), Utils.parseUnits("100", 18))).to.be.equal(Utils.parseUnits("100", 18));
		debugLog("[Utils Test 9] min & max verified");
	});

	it('Should return bytes32ToString() correctly (including empty and full 32-byte strings)', async () => {
		const testString = "Dexalot is awesome!";
		const testBytes32 = Utils.fromUtf8(testString);
		expect(await utilsLibraryMock.bytes32ToString(testBytes32)).to.be.equal(testString);

		// Empty bytes32 -> ""
		expect(await utilsLibraryMock.bytes32ToString(ethers.constants.HashZero)).to.be.equal("");

		// Full 32-byte non-zero string (covers `i < 32` loop boundary without null terminator)
		const full32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
		expect(await utilsLibraryMock.bytes32ToString(ethers.utils.hexlify(ethers.utils.toUtf8Bytes(full32)))).to.be.equal(full32);
		debugLog("[Utils Test 10] bytes32ToString verified (short, empty, full 32B)");
	});

	it('Should return stringToBytes32() correctly', async () => {
		const testString = "Dexalot is awesome!";
		const testBytes32 = Utils.fromUtf8(testString);
		expect(await utilsLibraryMock.stringToBytes32(testString)).to.be.equal(testBytes32);
		expect(await utilsLibraryMock.stringToBytes32("")).to.be.equal(ethers.constants.HashZero);
		debugLog("[Utils Test 11] stringToBytes32 verified");
	});

	it('Should return isOptionSet() correctly', async () => {
		expect(await utilsLibraryMock.isOptionSet("0x01", 0)).to.be.true;
		expect(await utilsLibraryMock.isOptionSet("0x01", 1)).to.be.false;
		expect(await utilsLibraryMock.isOptionSet("0x05", 0)).to.be.true;
		expect(await utilsLibraryMock.isOptionSet("0x05", 2)).to.be.true;
		expect(await utilsLibraryMock.isOptionSet("0x00", 0)).to.be.false;
		debugLog("[Utils Test 12] isOptionSet verified");
	});

	it('Should return truncateQuantity() correctly', async () => {
		const qty18 = Utils.parseUnits("1.234567891234567891", 18);
		expect(await utilsLibraryMock.truncateQuantity(qty18, 18, 18)).to.be.equal(qty18);
		expect(await utilsLibraryMock.truncateQuantity(qty18, 6, 18)).to.be.equal(qty18);
		expect(await utilsLibraryMock.truncateQuantity(qty18, 18, 6)).to.be.equal(Utils.parseUnits("1.234567", 18));
		expect(await utilsLibraryMock.truncateQuantity(qty18, 18, 8)).to.be.equal(Utils.parseUnits("1.23456789", 18));
		debugLog("[Utils Test 13] truncateQuantity verified");
	});

	it('Should return getIdForToken() correctly', async () => {
		const avax = Utils.fromUtf8("AVAX");
		expect(await utilsLibraryMock.getIdForToken(avax, 43114)).to.be.equal(Utils.fromUtf8("AVAX43114"));
		debugLog("[Utils Test 14] getIdForToken verified");
	});

	it('Should return maxRoundingDust() correctly across all decimal branches', async () => {
		// > 8 decimals: 10 ** (dec - 7)
		const dust18 = await utilsLibraryMock.maxRoundingDust(18);
		const dust9 = await utilsLibraryMock.maxRoundingDust(9);
		expect(dust18).to.be.equal(BigNumber.from(10).pow(11)); // 1e11 wei
		expect(dust9).to.be.equal(BigNumber.from(10).pow(2));   // 100

		// == 8 decimals: 2 satoshis
		const dust8 = await utilsLibraryMock.maxRoundingDust(8);
		expect(dust8).to.be.equal(2);

		// < 8 decimals: 10 raw units
		const dust6 = await utilsLibraryMock.maxRoundingDust(6);
		const dust0 = await utilsLibraryMock.maxRoundingDust(0);
		expect(dust6).to.be.equal(10);
		expect(dust0).to.be.equal(10);

		debugLog(
			"[Utils Test 15] maxRoundingDust -> 18dec:", dust18.toString(),
			"| 9dec:", dust9.toString(),
			"| 8dec:", dust8.toString(),
			"| 6dec:", dust6.toString(),
			"| 0dec:", dust0.toString()
		);
	});

	it('Should return getBalance() correctly for native and ERC20 tokens', async () => {
		const [owner, user] = await ethers.getSigners();
		const MockTokenFactory = await ethers.getContractFactory("MockToken");
		const mockToken = (await MockTokenFactory.deploy("Mock USDC", "USDC", 6)) as MockToken;
		const mintAmount = Utils.parseUnits("500", 6);
		await mockToken.mint(user.address, mintAmount);

		const expectedNative = await ethers.provider.getBalance(owner.address);
		expect(await utilsLibraryMock.getBalance(ethers.constants.AddressZero, owner.address)).to.be.equal(expectedNative);
		expect(await utilsLibraryMock.getBalance(mockToken.address, user.address)).to.be.equal(mintAmount);
		expect(await utilsLibraryMock.getBalance(mockToken.address, owner.address)).to.be.equal(0);
		debugLog("[Utils Test 16] getBalance verified");
	});

	it('Should execute sendNative() and revert with all NativeTransferError custom errors', async () => {
		const [owner, recipient] = await ethers.getSigners();
		const fundAmount = Utils.parseUnits("2", 18);
		const sendAmount = Utils.parseUnits("0.5", 18);

		await owner.sendTransaction({ to: utilsLibraryMock.address, value: fundAmount });

		// 2-arg overload - success
		await expect(() => utilsLibraryMock["sendNative(address,uint256)"](recipient.address, sendAmount)).to.changeEtherBalance(
			recipient,
			sendAmount
		);
		expect(await ethers.provider.getBalance(utilsLibraryMock.address)).to.be.equal(fundAmount.sub(sendAmount));

		// 2-arg overload - revert with NativeTransferFailed (DEFAULT)
		await expect(
			utilsLibraryMock["sendNative(address,uint256)"](recipient.address, Utils.parseUnits("10", 18))
		).to.be.revertedWithCustomError(utilsLibraryMock, "NativeTransferFailed");

		// 3-arg overload - all 4 NativeTransferError enum branches:
		// 0 = DEFAULT, 1 = NATIVE_REFUND_FAILED, 2 = FEE_REFUND_FAILED, 3 = FEE_REFUND_FAILED_2
		const overAmount = Utils.parseUnits("10", 18);
		await expect(
			utilsLibraryMock["sendNative(address,uint256,uint8)"](recipient.address, overAmount, 0)
		).to.be.revertedWithCustomError(utilsLibraryMock, "NativeTransferFailed");
		await expect(
			utilsLibraryMock["sendNative(address,uint256,uint8)"](recipient.address, overAmount, 1)
		).to.be.revertedWithCustomError(utilsLibraryMock, "NativeRefundFailed");
		await expect(
			utilsLibraryMock["sendNative(address,uint256,uint8)"](recipient.address, overAmount, 2)
		).to.be.revertedWithCustomError(utilsLibraryMock, "FeeRefundFailed");
		await expect(
			utilsLibraryMock["sendNative(address,uint256,uint8)"](recipient.address, overAmount, 3)
		).to.be.revertedWithCustomError(utilsLibraryMock, "FeeRefundFailed2");
		debugLog("[Utils Test 17] sendNative 2-arg & all 4 NativeTransferError branches verified");
	});

	it('Should return slice() correctly (including 0-length, 32-byte aligned, and multi-word slices)', async () => {
		const testString = "Dexalot is awesome!";
		const testBytes32 = Utils.fromUtf8(testString);

		// fail - length parameter passed cannot be larger than bytes.length + 31
		await expect(utilsLibraryMock.slice(testBytes32, 0, 96)).to.be.revertedWith("slice_overflow");
		// fail - start + length <= bytes.length
		await expect(utilsLibraryMock.slice(testBytes32, 30, 5)).to.be.revertedWith("slice_outOfBounds");

		// Partial slice (< 32 bytes)
		expect(await utilsLibraryMock.slice(testBytes32, 10, 5)).to.be.equal("0x2061776573");

		// Zero-length slice (covers `default` assembly branch)
		expect(await utilsLibraryMock.slice(testBytes32, 0, 0)).to.be.equal("0x");

		// Exact 32-byte slice (covers `lengthmod == 0` assembly branch)
		expect(await utilsLibraryMock.slice(testBytes32, 0, 32)).to.be.equal(testBytes32);

		// Multi-word slice (> 32 bytes, e.g., 40 bytes out of 64-byte payload)
		const twoWords = ethers.utils.hexConcat([testBytes32, testBytes32]);
		const slice40 = await utilsLibraryMock.slice(twoWords, 4, 40);
		expect(ethers.utils.hexDataLength(slice40)).to.be.equal(40);
		debugLog("[Utils Test 18] slice verified (overflow, OOB, partial, 0B, 32B, 40B)");
	});

	it('Should verify scaleQuantity(), checkNonZero(), checkNonZeroAmount(), removeFromAddressArray(), and bubbleRevert()', async () => {
		const [owner, user1, user2] = await ethers.getSigners();

		// 1. scaleQuantity across ==, >, and < decimals
		const val18 = Utils.parseUnits("12.345678", 18);
		const val6 = Utils.parseUnits("12.345678", 6);
		expect(await utilsLibraryMock.scaleQuantity(val18, 18, 18)).to.be.equal(val18);
		expect(await utilsLibraryMock.scaleQuantity(val18, 18, 6)).to.be.equal(val6);
		expect(await utilsLibraryMock.scaleQuantity(val6, 6, 18)).to.be.equal(val18);

		// 2. checkNonZero & checkNonZeroAmount
		await utilsLibraryMock.checkNonZero(owner.address);
		await expect(utilsLibraryMock.checkNonZero(ethers.constants.AddressZero))
			.to.be.revertedWithCustomError(utilsLibraryMock, "ZeroAddress");

		await utilsLibraryMock.checkNonZeroAmount(1);
		await expect(utilsLibraryMock.checkNonZeroAmount(0))
			.to.be.revertedWithCustomError(utilsLibraryMock, "ZeroAmount");

		// 3. removeFromAddressArray (swap-and-pop hit at middle, hit at end, miss, and empty)
		const resMid = await utilsLibraryMock.callStatic.testRemoveFromAddressArray(
			[owner.address, user1.address, user2.address],
			owner.address
		);
		expect(resMid).to.deep.equal([user2.address, user1.address]);

		const resMiss = await utilsLibraryMock.callStatic.testRemoveFromAddressArray(
			[owner.address, user1.address],
			user2.address
		);
		expect(resMiss).to.deep.equal([owner.address, user1.address]);

		const resEmpty = await utilsLibraryMock.callStatic.testRemoveFromAddressArray([], owner.address);
		expect(resEmpty).to.deep.equal([]);

		// 4. bubbleRevert re-throws exact ABI-encoded revert reason
		const errSelector = ethers.utils.id("Error(string)").slice(0, 10);
		const encodedMsg = ethers.utils.defaultAbiCoder.encode(["string"], ["custom-bubbled-error"]).slice(2);
		await expect(utilsLibraryMock.bubbleRevert(errSelector + encodedMsg)).to.be.revertedWith("custom-bubbled-error");
		debugLog("[Utils Test 19] scaleQuantity, checkNonZero, checkNonZeroAmount, removeFromAddressArray & bubbleRevert verified");
	});
});

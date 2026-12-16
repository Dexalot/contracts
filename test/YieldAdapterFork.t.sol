// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import {IERC20} from "@openzeppelin-v5/token/ERC20/IERC20.sol";
import {ERC1967Proxy} from "@openzeppelin-v5/proxy/ERC1967/ERC1967Proxy.sol";
import {AaveYieldAdapter} from "contracts/yieldAdapters/AaveYieldAdapter.sol";
import {AvalancheYieldAdapter} from "contracts/yieldAdapters/AvalancheYieldAdapter.sol";
import {IPortfolio} from "contracts/interfaces/IPortfolio.sol";
import {IAaveV4Spoke} from "contracts/interfaces/IAaveV4Interfaces.sol";
import {IQiToken} from "contracts/interfaces/IBenqiInterfaces.sol";
import {UtilsLibrary} from "contracts/library/UtilsLibrary.sol";
import {YieldErrors} from "contracts/library/YieldErrors.sol";

/// @dev PortfolioMain is solc 0.8.17, so it is reached through this interface and deployed from its artifact
interface IPortfolioMainFork {
    function VERSION() external view returns (bytes32);
    function DEFAULT_ADMIN_ROLE() external view returns (bytes32);
    function getRoleMember(bytes32 role, uint256 index) external view returns (address);
    function portfolioBridge() external view returns (address);
    function wrappedNative() external view returns (bytes32);
    function yieldAdapter() external view returns (address);
    function bridgeFeeCollected(bytes32 symbol) external view returns (uint256);
    function getTokenList() external view returns (bytes32[] memory);
    function getTokenDetails(bytes32 symbol) external view returns (IPortfolio.TokenDetails memory);
    function setYieldAdapter(address adapter) external;
    function collectBridgeFees(bytes32[] calldata symbols) external;
    function setYieldStakeBps(bytes32 symbol, uint16 bps) external;
    function processXFerPayload(IPortfolio.XFER calldata xfer) external;
}

/// @dev The TokenDetails of the live 2.7.0 contract, before yieldStakeBps was added
interface IPortfolioMainV2 {
    struct TokenDetailsV2 {
        uint8 decimals;
        address tokenAddress;
        uint8 auctionMode;
        uint32 srcChainId;
        uint8 l1Decimals;
        bytes32 symbol;
        bytes32 symbolId;
        bytes32 sourceChainSymbol;
        bool isVirtual;
    }

    function getTokenDetails(bytes32 symbol) external view returns (TokenDetailsV2 memory);
}

interface IAaveV3Admin {
    struct ReserveConfigurationMap {
        uint256 data;
    }

    function getPoolConfigurator() external view returns (address);
    function getVirtualUnderlyingBalance(address asset) external view returns (uint128);
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
    function borrow(address asset, uint256 amount, uint256 rateMode, uint16 referralCode, address onBehalfOf) external;
    function setConfiguration(address asset, ReserveConfigurationMap calldata configuration) external;
    function getConfiguration(address asset) external view returns (uint256);
}

interface ISpokeConfig {
    function supply(uint256 reserveId, uint256 amount, address onBehalfOf) external returns (uint256, uint256);
    function borrow(uint256 reserveId, uint256 amount, address onBehalfOf) external returns (uint256, uint256);
    function setUsingAsCollateral(uint256 reserveId, bool usingAsCollateral, address onBehalfOf) external;
    function getReserveConfig(
        uint256 reserveId
    )
        external
        view
        returns (uint24 collateralRisk, bool paused, bool frozen, bool borrowable, bool receiveSharesEnabled);
}

interface IBenqiRewards {
    function claimReward(uint8 rewardType, address holder, address[] calldata qiTokens) external;
}

/// @dev Fork setup shared with PortfolioFlowFork.t.sol
abstract contract YieldForkBase is Test {
    IPortfolioMainFork constant PM = IPortfolioMainFork(0x1FD108cf42A59c635bD4703b8DbC8a741ff834Be);
    address constant V3_PROVIDER = 0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb;
    address constant V4_MAIN_SPOKE = 0x435272CefF93a1E657E8ABfdf0A13e95900A3a56;
    address constant COMPTROLLER = 0x486Af39519B4Dc9a7fCcd318217352830E8AD9b4;
    address constant QI = 0x8729438EB15e2C8B576fCc6AeCdA6A148776C0F5;
    address constant WAVAX = 0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7;
    // ERC-1967 implementation slot
    bytes32 constant IMPL_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    bytes32 constant AVAX = "AVAX";
    bytes32 constant USDC = "USDC";
    bytes32 constant USDT = "USDt";
    bytes32 constant BTC = "BTC.b";
    bytes32 constant ETH = "WETH.e";
    bytes32 constant EURC = "EURC";

    AvalancheYieldAdapter adapter;
    address admin;
    address bridge;
    address keeper = makeAddr("keeper");
    address trader = makeAddr("trader");
    uint64 nonce;
    mapping(bytes32 => address) qiToken;

    // prod state read before the implementation swap
    bytes32[] tokensBefore;
    mapping(bytes32 => IPortfolioMainV2.TokenDetailsV2) detailsBefore;
    mapping(bytes32 => uint256) feesBefore;
    bytes32 versionBefore;

    function setUp() public {
        string memory rpc = vm.envOr("AVAX_RPC", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
        }
        uint256 forkBlock = vm.envOr("AVAX_FORK_BLOCK", uint256(0));
        if (forkBlock == 0) {
            vm.createSelectFork(rpc);
            // a few blocks back, public RPC nodes do not all have the latest one
            forkBlock = block.number - 20;
            vm.rollFork(forkBlock);
        } else {
            vm.createSelectFork(rpc, forkBlock);
        }

        versionBefore = PM.VERSION();
        tokensBefore = PM.getTokenList();
        for (uint256 i = 0; i < tokensBefore.length; i++) {
            bytes32 symbol = tokensBefore[i];
            feesBefore[symbol] = PM.bridgeFeeCollected(symbol);
            // 3.0.0 returns one more field, this only reads while the live contract is older
            if (versionBefore == bytes32("2.7.0")) {
                detailsBefore[symbol] = IPortfolioMainV2(address(PM)).getTokenDetails(symbol);
            }
        }

        _upgrade(address(PM), "PortfolioMain.sol:PortfolioMain");
        _upgrade(PM.portfolioBridge(), "PortfolioBridgeMain.sol:PortfolioBridgeMain");

        admin = PM.getRoleMember(PM.DEFAULT_ADMIN_ROLE(), 0);
        bridge = PM.portfolioBridge();

        qiToken[AVAX] = 0x5C0401e81Bc07Ca70fAD469b451682c0d747Ef1c;
        qiToken[USDC] = 0xB715808a78F6041E46d61Cb123C9B4A27056AE9C;
        qiToken[USDT] = 0xd8fcDa6ec4Bdc547C0827B8804e89aCd817d56EF;
        qiToken[BTC] = 0x89a415b3D20098E6A6C8f7a59001C67BD3129821;
        qiToken[ETH] = 0x334AD834Cd4481BB02d09615E7c11a00579A7909;
        qiToken[EURC] = 0x7FA9442f28948E948e86C0258E361F1208699b41;

        address adapterImpl = address(new AvalancheYieldAdapter());
        vm.startPrank(admin);
        adapter = AvalancheYieldAdapter(
            payable(
                address(
                    new ERC1967Proxy(
                        adapterImpl,
                        abi.encodeCall(AaveYieldAdapter.initialize, (address(PM), V3_PROVIDER, V4_MAIN_SPOKE))
                    )
                )
            )
        );
        adapter.setWavax(WAVAX);
        adapter.setComptroller(COMPTROLLER);
        adapter.grantRole(adapter.KEEPER_ROLE(), keeper);
        PM.setYieldAdapter(address(adapter));
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- helpers

    function _upgrade(address proxy, string memory artifact) internal {
        vm.store(proxy, IMPL_SLOT, bytes32(uint256(uint160(vm.deployCode(artifact)))));
    }

    function _route(bytes32 symbol, AaveYieldAdapter.Venue venue) internal {
        address token = _token(symbol);
        vm.startPrank(admin);
        if (venue == AaveYieldAdapter.Venue.AAVE_V3) {
            adapter.setAaveV3Token(token);
        } else if (venue == AaveYieldAdapter.Venue.AAVE_V4) {
            adapter.setAaveV4Token(token);
        } else {
            adapter.setBenqiMarket(token, qiToken[symbol]);
        }
        vm.stopPrank();
    }

    /// @dev 0 means no cap
    function _setV3SupplyCap(address asset, uint256 cap) internal {
        address pool = address(adapter.aavePool());
        uint256 config = IAaveV3Admin(pool).getConfiguration(asset);
        config = (config & ~(((uint256(1) << 36) - 1) << 116)) | (cap << 116);
        vm.prank(IAaveV3Admin(V3_PROVIDER).getPoolConfigurator());
        IAaveV3Admin(pool).setConfiguration(asset, IAaveV3Admin.ReserveConfigurationMap(config));
    }

    /// @dev Another lender brings liquidity back
    function _supplyV3(address asset, uint256 amount) internal {
        address pool = address(adapter.aavePool());
        address lender = makeAddr("lender");
        _setV3SupplyCap(asset, 0);
        deal(asset, lender, amount);
        vm.startPrank(lender);
        IERC20(asset).approve(pool, amount);
        IAaveV3Admin(pool).supply(asset, amount, lender, 0);
        vm.stopPrank();
    }

    /// @dev Borrows USDC from Aave V3 against BTC.b until only `left` can be withdrawn
    function _borrowV3Down(address asset, uint256 left) internal {
        address pool = address(adapter.aavePool());
        address btc = _token(BTC);
        _setV3SupplyCap(btc, 0);
        uint256 config = IAaveV3Admin(pool).getConfiguration(asset) & ~(((uint256(1) << 36) - 1) << 80);
        vm.prank(IAaveV3Admin(V3_PROVIDER).getPoolConfigurator());
        IAaveV3Admin(pool).setConfiguration(asset, IAaveV3Admin.ReserveConfigurationMap(config));

        address whale = makeAddr("whale");
        deal(btc, whale, 5_000e8);
        uint256 amount = IAaveV3Admin(pool).getVirtualUnderlyingBalance(asset) - left;
        vm.startPrank(whale);
        IERC20(btc).approve(pool, type(uint256).max);
        IAaveV3Admin(pool).supply(btc, 5_000e8, whale, 0);
        IAaveV3Admin(pool).borrow(asset, amount, 2, 0, whale);
        vm.stopPrank();
    }

    function _setStake(bytes32 symbol, uint16 bps) internal {
        vm.prank(admin);
        PM.setYieldStakeBps(symbol, bps);
    }

    function _rebalance(bytes32 symbol) internal {
        vm.prank(keeper);
        adapter.rebalanceYield(symbol);
    }

    /// @dev A withdrawal as it arrives from the L1. Returns what the trader received
    function _withdraw(bytes32 symbol, uint256 quantity) internal returns (uint256) {
        address token = _token(symbol);
        uint256 before = UtilsLibrary.getBalance(token, trader);
        IPortfolio.XFER memory xfer = _xfer(symbol, quantity);
        vm.prank(bridge);
        PM.processXFerPayload(xfer);
        return UtilsLibrary.getBalance(token, trader) - before;
    }

    function _expectWithdrawReverts(bytes32 symbol, uint256 quantity) internal {
        IPortfolio.XFER memory xfer = _xfer(symbol, quantity);
        vm.prank(bridge);
        vm.expectRevert();
        PM.processXFerPayload(xfer);
    }

    function _xfer(bytes32 symbol, uint256 quantity) internal returns (IPortfolio.XFER memory) {
        // every token on Avalanche has the same decimals on the L1, so quantities need no scaling
        IPortfolio.TokenDetails memory d = PM.getTokenDetails(symbol);
        assertEq(d.decimals, d.l1Decimals, "decimals match the L1");
        return
            IPortfolio.XFER(
                ++nonce,
                IPortfolio.Tx.WITHDRAW,
                bytes32(uint256(uint160(trader))),
                symbol,
                quantity,
                block.timestamp,
                bytes18(0)
            );
    }

    function _token(bytes32 symbol) internal view returns (address) {
        return PM.getTokenDetails(symbol).tokenAddress;
    }

    function _balance(bytes32 symbol) internal view returns (uint256) {
        return UtilsLibrary.getBalance(_token(symbol), address(PM));
    }

    function _idle(bytes32 symbol) internal view returns (uint256) {
        return _balance(symbol) - PM.bridgeFeeCollected(symbol);
    }

    function _dust(bytes32 symbol) internal view returns (uint256) {
        return UtilsLibrary.maxRoundingDust(PM.getTokenDetails(symbol).decimals);
    }
}

/// @dev Yield adapters against the real Aave V3, Aave V4 and BENQI on Avalanche, with our live PortfolioMain.
///      Run with AVAX_RPC set, the tests are skipped without it. AVAX_FORK_BLOCK pins the block (needs an archive RPC):
///        AVAX_RPC=<avalanche rpc> forge test --match-path test/YieldAdapterFork.t.sol
///      Real: the PortfolioMain proxy with its prod storage, balances and tokens, and all three lending venues.
///      setUp swaps the proxy to this repo's implementation, on the fork only. Withdrawals are sent as the live
///      PortfolioBridge, so message delivery itself is not covered.
contract YieldAdapterForkTest is YieldForkBase {
    // ---------------------------------------------------------------- upgrade

    function test_fork_upgrade_keepsProdState() public view {
        assertEq(PM.VERSION(), bytes32("3.0.0"), "version");
        bytes32[] memory tokens = PM.getTokenList();
        assertEq(tokens.length, tokensBefore.length, "token count");
        for (uint256 i = 0; i < tokens.length; i++) {
            bytes32 symbol = tokens[i];
            assertEq(symbol, tokensBefore[i], "token order");
            assertEq(PM.bridgeFeeCollected(symbol), feesBefore[symbol], "bridge fees");
            IPortfolio.TokenDetails memory d = PM.getTokenDetails(symbol);
            assertEq(d.yieldStakeBps, 0, "yield starts off");
            if (versionBefore == bytes32("2.7.0")) {
                IPortfolioMainV2.TokenDetailsV2 memory b = detailsBefore[symbol];
                assertEq(d.decimals, b.decimals, "decimals");
                assertEq(d.l1Decimals, b.l1Decimals, "l1 decimals");
                assertEq(d.tokenAddress, b.tokenAddress, "token address");
                assertEq(d.srcChainId, b.srcChainId, "chain id");
                assertEq(d.symbol, b.symbol, "symbol");
                assertEq(d.symbolId, b.symbolId, "symbol id");
                assertEq(d.sourceChainSymbol, b.sourceChainSymbol, "source symbol");
                assertEq(d.isVirtual, b.isVirtual, "virtual flag");
            }
        }
    }

    // ---------------------------------------------------------------- stake, withdraw, harvest, unstake per venue

    function test_fork_aaveV3_USDC() public {
        _fullCycle(USDC, AaveYieldAdapter.Venue.AAVE_V3);
    }

    function test_fork_aaveV3_USDT() public {
        _fullCycle(USDT, AaveYieldAdapter.Venue.AAVE_V3);
    }

    function test_fork_aaveV3_BTC() public {
        _fullCycle(BTC, AaveYieldAdapter.Venue.AAVE_V3);
    }

    function test_fork_aaveV3_ETH() public {
        _fullCycle(ETH, AaveYieldAdapter.Venue.AAVE_V3);
    }

    function test_fork_aaveV3_EURC() public {
        _fullCycle(EURC, AaveYieldAdapter.Venue.AAVE_V3);
    }

    /// @dev The live WAVAX market is over its supply cap, so the cap is lifted to reach the wrap and unwrap path
    function test_fork_aaveV3_AVAX() public {
        _setV3SupplyCap(WAVAX, 0);
        _fullCycle(AVAX, AaveYieldAdapter.Venue.AAVE_V3);
    }

    function test_fork_aaveV4_USDC() public {
        _fullCycle(USDC, AaveYieldAdapter.Venue.AAVE_V4);
    }

    function test_fork_aaveV4_USDT() public {
        _fullCycle(USDT, AaveYieldAdapter.Venue.AAVE_V4);
    }

    function test_fork_aaveV4_BTC() public {
        _fullCycle(BTC, AaveYieldAdapter.Venue.AAVE_V4);
    }

    function test_fork_aaveV4_ETH() public {
        _fullCycle(ETH, AaveYieldAdapter.Venue.AAVE_V4);
    }

    function test_fork_aaveV4_EURC() public {
        _fullCycle(EURC, AaveYieldAdapter.Venue.AAVE_V4);
    }

    function test_fork_aaveV4_AVAX() public {
        _fullCycle(AVAX, AaveYieldAdapter.Venue.AAVE_V4);
    }

    function test_fork_benqi_USDC() public {
        _fullCycle(USDC, AaveYieldAdapter.Venue.BENQI);
    }

    function test_fork_benqi_USDT() public {
        _fullCycle(USDT, AaveYieldAdapter.Venue.BENQI);
    }

    function test_fork_benqi_BTC() public {
        _fullCycle(BTC, AaveYieldAdapter.Venue.BENQI);
    }

    function test_fork_benqi_ETH() public {
        _fullCycle(ETH, AaveYieldAdapter.Venue.BENQI);
    }

    function test_fork_benqi_EURC() public {
        _fullCycle(EURC, AaveYieldAdapter.Venue.BENQI);
    }

    function test_fork_benqi_AVAX() public {
        _fullCycle(AVAX, AaveYieldAdapter.Venue.BENQI);
    }

    // ---------------------------------------------------------------- interface checks

    /// @dev Our Reserve struct has to decode to what the spoke itself reports, for every listed reserve
    function test_fork_aaveV4_reserveLayoutMatchesSpoke() public view {
        IAaveV4Spoke spoke = IAaveV4Spoke(V4_MAIN_SPOKE);
        uint256 count = spoke.getReserveCount();
        assertGt(count, 0, "reserves");
        for (uint256 i = 0; i < count; i++) {
            IAaveV4Spoke.Reserve memory r = spoke.getReserve(i);
            (uint24 risk, bool paused, bool frozen, bool borrowable, ) = ISpokeConfig(V4_MAIN_SPOKE).getReserveConfig(
                i
            );
            assertEq(r.collateralRisk, risk, "collateral risk");
            assertEq(r.flags & 1 != 0, paused, "paused flag");
            assertEq(r.flags & 2 != 0, frozen, "frozen flag");
            assertEq(r.flags & 4 != 0, borrowable, "borrowable flag");
        }
    }

    /// @dev The adapter swallows claim failures, so check the comptroller accepts this exact call by itself
    function test_fork_benqi_rewardClaim() public {
        _route(AVAX, AaveYieldAdapter.Venue.BENQI);
        _setStake(AVAX, 5000);
        _rebalance(AVAX);
        vm.warp(block.timestamp + 30 days);

        address[] memory markets = new address[](1);
        markets[0] = qiToken[AVAX];
        IBenqiRewards(COMPTROLLER).claimReward(0, address(adapter), markets);
        IBenqiRewards(COMPTROLLER).claimReward(1, address(adapter), markets);

        uint256 qi = IERC20(QI).balanceOf(address(adapter));
        uint256 avax = address(adapter).balance;
        uint256 principal = adapter.principalStaked(address(0));
        vm.prank(admin);
        adapter.claimAndSweepBenqiRewards(QI, trader);
        assertGe(IERC20(QI).balanceOf(trader), qi, "QI swept");
        assertGe(trader.balance, avax, "AVAX swept");
        assertEq(adapter.principalStaked(address(0)), principal, "principal untouched");
    }

    /// @dev aUSDC still lists an ended sAVAX reward, and sAVAX reverts on a zero transfer, so claiming all rewards
    ///      at once reverts. Claiming one reward at a time is the way out
    function test_fork_aaveV3_rewardClaim() public {
        _route(USDC, AaveYieldAdapter.Venue.AAVE_V3);
        _setStake(USDC, 5000);
        _rebalance(USDC);
        vm.warp(block.timestamp + 30 days);

        vm.startPrank(admin);
        vm.expectRevert(bytes("TRANSFER_ZERO_VALUE"));
        adapter.claimAndSweepRewards(trader);

        (, address aToken, ) = adapter.tokenRoutes(_token(USDC));
        address[] memory assets = new address[](1);
        assets[0] = aToken;
        adapter.claimReward(assets, WAVAX, type(uint256).max, trader);
        vm.stopPrank();
    }

    /// @dev PortfolioMain covers rounding dust from bridge fees so that small shortfalls always settle
    function test_fork_benqi_dustShortfall() public {
        _route(AVAX, AaveYieldAdapter.Venue.BENQI);
        _setStake(AVAX, 5000);
        _rebalance(AVAX);
        uint256 quantity = _idle(AVAX) + 1;
        assertGe(_withdraw(AVAX, quantity) + _dust(AVAX), quantity, "trader paid");
    }

    // ---------------------------------------------------------------- venue problems

    function test_fork_lowLiquidity_aaveV3() public {
        _lowLiquidity(AaveYieldAdapter.Venue.AAVE_V3);
    }

    function test_fork_lowLiquidity_benqi() public {
        _lowLiquidity(AaveYieldAdapter.Venue.BENQI);
    }

    /// @dev Aave pauses USDC: idle funds still pay out, the staked part waits, and nothing is lost once it is unpaused
    function test_fork_paused_aaveV3() public {
        _route(USDC, AaveYieldAdapter.Venue.AAVE_V3);
        _setStake(USDC, 5000);
        _rebalance(USDC);
        address usdc = _token(USDC);
        address pool = address(adapter.aavePool());
        address configurator = IAaveV3Admin(V3_PROVIDER).getPoolConfigurator();
        uint256 config = IAaveV3Admin(pool).getConfiguration(usdc);
        uint256 principal = adapter.principalStaked(usdc);

        vm.prank(configurator);
        IAaveV3Admin(pool).setConfiguration(usdc, IAaveV3Admin.ReserveConfigurationMap(config | (1 << 60)));
        assertEq(adapter.getAvailableLiquidity(usdc), 0, "no liquidity while paused");

        uint256 idle = _idle(USDC);
        _withdraw(USDC, idle / 2);
        assertEq(IERC20(usdc).balanceOf(trader), idle / 2, "idle still pays");
        _expectWithdrawReverts(USDC, _idle(USDC) + principal / 2);
        _setStake(USDC, 0);
        _rebalance(USDC);
        assertEq(adapter.principalStaked(usdc), principal, "principal untouched while paused");

        vm.prank(configurator);
        IAaveV3Admin(pool).setConfiguration(usdc, IAaveV3Admin.ReserveConfigurationMap(config));
        _rebalance(USDC);
        assertEq(adapter.principalStaked(usdc), 0, "unstaked after unpause");
    }

    /// @dev Staking into a full market reverts and leaves every token where it was
    function test_fork_supplyCapFull_aaveV3() public {
        _route(USDC, AaveYieldAdapter.Venue.AAVE_V3);
        _setV3SupplyCap(_token(USDC), 1);
        _setStake(USDC, 5000);
        uint256 balance = _balance(USDC);
        vm.prank(keeper);
        vm.expectRevert(bytes4(keccak256("SupplyCapExceeded()")));
        adapter.rebalanceYield(USDC);
        assertEq(_balance(USDC), balance, "funds stay in the portfolio");
        assertEq(adapter.principalStaked(_token(USDC)), 0, "nothing staked");
    }

    // ---------------------------------------------------------------- moving between venues

    function test_fork_moveBetweenVenues() public {
        address usdc = _token(USDC);
        uint256 start = _balance(USDC);
        _route(USDC, AaveYieldAdapter.Venue.AAVE_V3);
        _setStake(USDC, 5000);
        _rebalance(USDC);

        // a route cannot change while funds are staked in it
        vm.prank(admin);
        vm.expectRevert(YieldErrors.InvalidMarketConfiguration.selector);
        adapter.setBenqiMarket(usdc, qiToken[USDC]);

        _setStake(USDC, 0);
        vm.prank(admin);
        adapter.withdrawPrincipalToPortfolio(usdc);
        _route(USDC, AaveYieldAdapter.Venue.BENQI);
        _setStake(USDC, 5000);
        _rebalance(USDC);
        assertApproxEqAbs(adapter.principalStaked(usdc), start / 2, 2 * _dust(USDC), "staked in BENQI");

        _setStake(USDC, 0);
        _rebalance(USDC);
        assertGe(_balance(USDC) + 4 * _dust(USDC), start, "nothing lost moving");
    }

    // ---------------------------------------------------------------- fuzz on real share rounding

    /// forge-config: default.fuzz.runs = 64
    function testFuzz_fork_aaveV3(uint256 tokenSeed, uint256 bps, uint256 share, uint256 wait) public {
        _fuzzCycle(AaveYieldAdapter.Venue.AAVE_V3, tokenSeed, bps, share, wait);
    }

    /// forge-config: default.fuzz.runs = 64
    function testFuzz_fork_aaveV4(uint256 tokenSeed, uint256 bps, uint256 share, uint256 wait) public {
        _fuzzCycle(AaveYieldAdapter.Venue.AAVE_V4, tokenSeed, bps, share, wait);
    }

    /// forge-config: default.fuzz.runs = 64
    function testFuzz_fork_benqi(uint256 tokenSeed, uint256 bps, uint256 share, uint256 wait) public {
        _fuzzCycle(AaveYieldAdapter.Venue.BENQI, tokenSeed, bps, share, wait);
    }

    // ---------------------------------------------------------------- flows

    function _fullCycle(bytes32 symbol, AaveYieldAdapter.Venue venue) internal {
        address token = _token(symbol);
        uint256 dust = _dust(symbol);
        uint256 start = _balance(symbol);
        uint256 fees = PM.bridgeFeeCollected(symbol);
        assertGt(start, fees, "prod balance to test with");

        // stake half
        _route(symbol, venue);
        _setStake(symbol, 5000);
        _rebalance(symbol);
        uint256 staked = adapter.principalStaked(token);
        assertApproxEqAbs(staked, (start - fees) / 2, dust, "half staked");
        assertGe(adapter.getTotalUnderlying(token) + dust, staked, "venue holds the principal");
        assertApproxEqAbs(_balance(symbol) + staked, start, dust, "nothing lost staking");

        // a withdrawal larger than idle pulls the rest from the venue and pays in full
        uint256 quantity = _idle(symbol) + staked / 2;
        uint256 paid = _withdraw(symbol, quantity);
        assertGe(paid + dust, quantity, "trader paid");
        assertLe(paid, quantity, "trader not overpaid");
        assertApproxEqAbs(adapter.principalStaked(token), staked - staked / 2, dust, "principal after withdrawal");

        // yield goes to bridge fees and leaves the principal covered
        vm.warp(block.timestamp + 30 days);
        uint256 feesNow = PM.bridgeFeeCollected(symbol);
        uint256 accrued = adapter.getAccruedYield(token);
        // a market nobody borrows from pays nothing
        if (accrued <= 1) {
            vm.expectRevert(YieldErrors.NoYieldAvailable.selector);
        } else if (!_canHarvest(symbol)) {
            // off by one on this block, testFuzz_fork_aaveV3_harvest covers it
            vm.warp(block.timestamp + 1 hours);
            accrued = adapter.getAccruedYield(token);
        }
        vm.prank(keeper);
        adapter.harvestYield(symbol);
        assertApproxEqAbs(PM.bridgeFeeCollected(symbol) - feesNow, accrued, dust, "yield credited");
        assertGe(adapter.getTotalUnderlying(token) + dust, adapter.principalStaked(token), "principal covered");

        // and everything comes back
        uint256 principal = adapter.principalStaked(token);
        uint256 balance = _balance(symbol);
        _setStake(symbol, 0);
        _rebalance(symbol);
        assertLe(adapter.principalStaked(token), dust, "unstaked");
        assertGe(_balance(symbol) + dust, balance + principal, "principal returned");
    }

    function _fuzzCycle(
        AaveYieldAdapter.Venue venue,
        uint256 tokenSeed,
        uint256 bps,
        uint256 share,
        uint256 wait
    ) internal {
        bytes32 symbol = [AVAX, USDC, USDT, BTC, ETH, EURC][tokenSeed % 6];
        address token = _token(symbol);
        uint256 dust = _dust(symbol);
        uint256 start = _balance(symbol);
        uint256 fees = PM.bridgeFeeCollected(symbol);

        _route(symbol, venue);
        if (venue == AaveYieldAdapter.Venue.AAVE_V3) {
            _setV3SupplyCap(token == address(0) ? WAVAX : token, 0);
        }
        _setStake(symbol, uint16(bound(bps, 1, 10000)));
        _rebalance(symbol);
        vm.warp(block.timestamp + bound(wait, 0, 90 days));

        uint256 owed = _idle(symbol) + adapter.principalStaked(token);
        assertGe(owed + dust, start - fees, "nothing lost staking");
        uint256 quantity = bound(share, 1, owed);
        // BENQI reverts on a shortfall worth less than one qiToken unit, test_fork_benqi_dustShortfall covers it
        uint256 idle = _idle(symbol);
        if (venue == AaveYieldAdapter.Venue.BENQI && quantity > idle && quantity - idle <= dust) {
            quantity = idle;
        }
        vm.assume(quantity > 0);
        uint256 paid = _withdraw(symbol, quantity);
        assertGe(paid + dust, quantity, "trader paid");
        assertLe(paid, quantity, "trader not overpaid");
        assertGe(adapter.getTotalUnderlying(token) + dust, adapter.principalStaked(token), "principal covered");

        _setStake(symbol, 0);
        // the same BENQI limit applies to unstaking, a leftover that small is cleared by the admin instead
        if (venue == AaveYieldAdapter.Venue.BENQI && adapter.principalStaked(token) <= dust) {
            vm.prank(admin);
            adapter.reconcilePrincipal(token);
        }
        _rebalance(symbol);
        assertLe(adapter.principalStaked(token), dust, "unstaked");
        assertGe(_idle(symbol) + 3 * dust, owed - quantity, "remaining users covered");
    }

    /// @dev The venue is nearly fully borrowed: idle pays, the rest reverts, and rebalance takes only what is there
    function _lowLiquidity(AaveYieldAdapter.Venue venue) internal {
        _route(USDC, venue);
        _setStake(USDC, 5000);
        _rebalance(USDC);
        address usdc = _token(USDC);
        (, address target, ) = adapter.tokenRoutes(usdc);
        uint256 principal = adapter.principalStaked(usdc);
        uint256 cash = IERC20(usdc).balanceOf(target);
        uint256 left = principal / 10;
        bool v3 = venue == AaveYieldAdapter.Venue.AAVE_V3;
        v3 ? _borrowV3Down(usdc, left) : deal(usdc, target, left);
        assertEq(adapter.getAvailableLiquidity(usdc), left, "liquidity left");

        _expectWithdrawReverts(USDC, _idle(USDC) + principal / 2);
        uint256 quantity = _idle(USDC) / 2;
        assertEq(_withdraw(USDC, quantity), quantity, "idle still pays");

        _setStake(USDC, 0);
        _rebalance(USDC);
        assertApproxEqAbs(adapter.principalStaked(usdc), principal - left, _dust(USDC), "took what was there");

        v3 ? _supplyV3(usdc, principal) : deal(usdc, target, cash);
        _rebalance(USDC);
        assertLe(adapter.principalStaked(usdc), _dust(USDC), "rest came back");
    }

    // ---------------------------------------------------------------- attacks

    /// @dev Aave V3 is almost fully borrowed. Taking out what is left must work, it is the whole point of the cap
    ///      on getAvailableLiquidity. The pool pays from its virtual balance, which is below aToken's token balance
    function test_fork_aaveV3_crunch_rebalance() public {
        (address usdc, uint256 left) = _crunchV3();
        _setStake(USDC, 0);
        uint256 principal = adapter.principalStaked(usdc);
        _rebalance(USDC);
        assertApproxEqAbs(adapter.principalStaked(usdc), principal - left, _dust(USDC), "took what was left");
    }

    function test_fork_aaveV3_crunch_adminWithdraw() public {
        (address usdc, uint256 left) = _crunchV3();
        vm.prank(admin);
        assertApproxEqAbs(adapter.withdrawPrincipalToPortfolio(usdc), left, _dust(USDC), "took what was left");
    }

    /// @dev Reported liquidity must never be more than the pool can pay out
    function test_fork_aaveV3_liquidityNotOverstated() public {
        bytes32[6] memory symbols = [AVAX, USDC, USDT, BTC, ETH, EURC];
        for (uint256 i = 0; i < symbols.length; i++) {
            _route(symbols[i], AaveYieldAdapter.Venue.AAVE_V3);
            address token = _token(symbols[i]);
            address asset = token == address(0) ? WAVAX : token;
            assertLe(
                adapter.getAvailableLiquidity(token),
                IAaveV3Admin(address(adapter.aavePool())).getVirtualUnderlyingBalance(asset),
                string(abi.encodePacked(symbols[i]))
            );
        }
    }

    function test_fork_aaveV4_crunch_rebalance() public {
        _route(USDC, AaveYieldAdapter.Venue.AAVE_V4);
        _setStake(USDC, 5000);
        _rebalance(USDC);
        address usdc = _token(USDC);
        uint256 principal = adapter.principalStaked(usdc);
        uint256 left = principal / 3;

        address eth = _token(ETH);
        address whale = makeAddr("whale");
        deal(eth, whale, 300e18);
        uint256 amount = adapter.getAvailableLiquidity(usdc) - left;
        vm.startPrank(whale);
        IERC20(eth).approve(V4_MAIN_SPOKE, type(uint256).max);
        ISpokeConfig(V4_MAIN_SPOKE).supply(4, 300e18, whale);
        ISpokeConfig(V4_MAIN_SPOKE).setUsingAsCollateral(4, true, whale);
        ISpokeConfig(V4_MAIN_SPOKE).borrow(2, amount, whale);
        vm.stopPrank();

        _setStake(USDC, 0);
        _rebalance(USDC);
        assertApproxEqAbs(adapter.principalStaked(usdc), principal - left, _dust(USDC), "took what was left");
    }

    /// @dev Every Aave deposit or withdrawal rounds a unit away from the principal, although the position itself earns.
    ///      After a few rebalances that adds up to more than maxRoundingDust, and the last user cannot withdraw
    function test_fork_aaveV3_lastUserCanLeave() public {
        _route(BTC, AaveYieldAdapter.Venue.AAVE_V3);
        uint256 owed = _idle(BTC);
        for (uint256 i = 0; i < 20; i++) {
            _setStake(BTC, i % 2 == 0 ? 8000 : 3000);
            vm.warp(block.timestamp + 1 days);
            _rebalance(BTC);
        }
        assertGt(_withdraw(BTC, owed), 0, "last user paid");
    }

    /// @dev There is yield to collect at any time, so the keeper's harvest must not revert
    function testFuzz_fork_aaveV3_harvest(uint256 wait) public {
        _route(USDC, AaveYieldAdapter.Venue.AAVE_V3);
        _setStake(USDC, 5000);
        _rebalance(USDC);
        vm.warp(block.timestamp + bound(wait, 1 days, 30 days));
        assertGt(adapter.getAccruedYield(_token(USDC)), 1e6, "over $1 of yield");
        vm.prank(keeper);
        adapter.harvestYield(USDC);
    }

    /// @dev Swapping the adapter has to end the old one's access to the portfolio's tokens
    function test_fork_oldAdapterLosesApproval() public {
        _route(USDC, AaveYieldAdapter.Venue.AAVE_V3);
        _setStake(USDC, 5000);
        address usdc = _token(USDC);
        vm.startPrank(admin);
        PM.setYieldAdapter(address(0));
        PM.setYieldStakeBps(USDC, 0);
        vm.stopPrank();
        assertEq(IERC20(usdc).allowance(address(PM), address(adapter)), 0, "old adapter still approved");
    }

    function testFuzz_fork_strangerCannotUseAdapter(address caller, uint256 amount) public {
        vm.assume(caller != admin && caller != keeper && caller != address(PM) && caller != address(0));
        address usdc = _token(USDC);
        bytes[14] memory calls = [
            abi.encodeCall(adapter.onWithdraw, (usdc, amount)),
            abi.encodeCall(adapter.rebalanceYield, (USDC)),
            abi.encodeCall(adapter.harvestYield, (USDC)),
            abi.encodeCall(adapter.withdrawPrincipalToPortfolio, (usdc)),
            abi.encodeCall(adapter.reconcilePrincipal, (usdc)),
            abi.encodeCall(adapter.sweepToken, (usdc, caller)),
            abi.encodeCall(adapter.setPortfolioMain, (caller)),
            abi.encodeCall(adapter.setAaveV3Token, (usdc)),
            abi.encodeCall(adapter.setAaveV4Token, (usdc)),
            abi.encodeCall(adapter.setBenqiMarket, (usdc, qiToken[USDC])),
            abi.encodeCall(adapter.disableTokenRoute, (usdc)),
            abi.encodeCall(adapter.claimAndSweepRewards, (caller)),
            abi.encodeCall(adapter.claimAndSweepBenqiRewards, (QI, caller)),
            abi.encodeCall(adapter.initialize, (caller, address(0), address(0)))
        ];
        for (uint256 i = 0; i < calls.length; i++) {
            vm.prank(caller);
            (bool ok, ) = address(adapter).call(calls[i]);
            assertFalse(ok, vm.toString(i));
        }
    }

    // ---------------------------------------------------------------- random sequences of everything

    /// forge-config: default.fuzz.runs = 40
    function testFuzz_fork_random_aaveV3(uint256 seed) public {
        _randomRun(AaveYieldAdapter.Venue.AAVE_V3, seed);
    }

    /// forge-config: default.fuzz.runs = 40
    function testFuzz_fork_random_aaveV4(uint256 seed) public {
        _randomRun(AaveYieldAdapter.Venue.AAVE_V4, seed);
    }

    /// forge-config: default.fuzz.runs = 40
    function testFuzz_fork_random_benqi(uint256 seed) public {
        _randomRun(AaveYieldAdapter.Venue.BENQI, seed);
    }

    /// @dev `owed` is what users hold on the L1. Nothing below may lose it, block a withdrawal or touch bridge fees
    function _randomRun(AaveYieldAdapter.Venue venue, uint256 seed) internal {
        bytes32 symbol = [AVAX, USDC, USDT, BTC, ETH, EURC][seed % 6];
        address token = _token(symbol);
        uint256 dust = _dust(symbol);
        uint256 owed = _idle(symbol);
        uint256 unit = owed / 10;
        // rounding lost so far, test_fork_aaveV3_lastUserCanLeave covers where it leads
        uint256 drift = dust;
        _route(symbol, venue);
        if (venue == AaveYieldAdapter.Venue.AAVE_V3) {
            _setV3SupplyCap(token == address(0) ? WAVAX : token, 0);
        }
        _setStake(symbol, 8000);

        for (uint256 step = 0; step < 40; step++) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            uint256 action = r % 13;
            r >>= 8;
            if (action < 2) {
                uint256 amount = bound(r, 1, unit);
                _fund(token, address(PM), amount);
                owed += amount;
            } else if (action < 5) {
                uint256 idle = _idle(symbol);
                // a third of them ask for just over what is idle
                uint256 quantity = action == 4 ? idle + bound(r, 1, 3 * dust) : bound(r, 1, owed);
                bool tooSmallForBenqi = venue == AaveYieldAdapter.Venue.BENQI &&
                    quantity > idle &&
                    quantity - idle <= dust;
                if (quantity == 0 || quantity > owed || tooSmallForBenqi) continue;
                // the last withdrawal is checked separately after the loop
                if (quantity > idle + adapter.principalStaked(token)) continue;
                uint256 paid = _withdraw(symbol, quantity);
                assertGe(paid + dust, quantity, "trader paid");
                assertLe(paid, quantity, "trader not overpaid");
                owed -= quantity;
                drift += 2;
            } else if (action == 5) {
                _setStake(symbol, uint16(bound(r, 0, 10000)));
            } else if (action < 9) {
                _tryRebalance(symbol, token);
                drift += 2;
            } else if (action == 9) {
                vm.warp(block.timestamp + bound(r, 1, 30 days));
            } else if (action == 10) {
                vm.prank(keeper);
                try adapter.harvestYield(symbol) {} catch {}
            } else if (action == 11) {
                bytes32[] memory symbols = new bytes32[](1);
                symbols[0] = symbol;
                vm.prank(admin);
                PM.collectBridgeFees(symbols);
            } else {
                // anyone can send tokens to the venue or the adapter
                (, address target, ) = adapter.tokenRoutes(token);
                if (token != address(0)) _fund(token, r % 2 == 0 ? target : address(adapter), bound(r, 1, unit));
            }

            uint256 principal = adapter.principalStaked(token);
            assertGe(_balance(symbol), PM.bridgeFeeCollected(symbol), "bridge fees backed");
            assertGe(adapter.getTotalUnderlying(token) + drift, principal, "principal backed by the venue");
            assertGe(_idle(symbol) + principal + drift, owed, "users covered");
        }

        // everyone leaves
        _setStake(symbol, 0);
        vm.prank(admin);
        adapter.withdrawPrincipalToPortfolio(token);
        assertLe(adapter.principalStaked(token), dust, "unstaked");
        assertGe(_idle(symbol) + drift + dust, owed, "last user covered");
    }

    /// @dev Staking may hit a venue cap. Unstaking more than dust has to work
    function _tryRebalance(bytes32 symbol, address token) internal {
        uint256 principal = adapter.principalStaked(token);
        uint256 target = ((_idle(symbol) + principal) * PM.getTokenDetails(symbol).yieldStakeBps) / 10000;
        vm.prank(keeper);
        try adapter.rebalanceYield(symbol) {} catch (bytes memory reason) {
            if (principal > target + _dust(symbol)) {
                assembly {
                    revert(add(reason, 32), mload(reason))
                }
            }
        }
    }

    function _canHarvest(bytes32 symbol) internal returns (bool ok) {
        uint256 snapshot = vm.snapshotState();
        vm.prank(keeper);
        (ok, ) = address(adapter).call(abi.encodeCall(adapter.harvestYield, (symbol)));
        vm.revertToState(snapshot);
    }

    function _fund(address token, address to, uint256 amount) internal {
        if (token == address(0)) {
            vm.deal(to, to.balance + amount);
        } else {
            deal(token, to, IERC20(token).balanceOf(to) + amount);
        }
    }

    function _crunchV3() internal returns (address usdc, uint256 left) {
        _route(USDC, AaveYieldAdapter.Venue.AAVE_V3);
        _setStake(USDC, 5000);
        _rebalance(USDC);
        usdc = _token(USDC);
        left = adapter.principalStaked(usdc) / 3;
        _borrowV3Down(usdc, left);
    }
}

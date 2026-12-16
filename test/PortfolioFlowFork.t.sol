// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import "./YieldAdapterFork.t.sol";
import {IPortfolioBridge} from "contracts/interfaces/IPortfolioBridge.sol";

interface IPortfolioFlow {
    function depositToken(
        address from,
        bytes32 symbol,
        uint256 quantity,
        IPortfolioBridge.BridgeProvider bridge
    ) external payable;
    function depositNative(address payable from, IPortfolioBridge.BridgeProvider bridge) external payable;
    function getMinDepositAmount(bytes32 symbol) external view returns (uint256);
    function getNativeBridgeFee(IPortfolioBridge.BridgeProvider bridge) external view returns (uint256);
    function bridgeParams(bytes32 symbol) external view returns (uint256 fee, uint256 ratio, bool used);
}

interface IIcmApp {
    function remoteChainIDs(uint32 chainId) external view returns (uint32 id, bytes32 blockchainId, bytes32 remote);
    function receiveTeleporterMessage(bytes32 blockchainId, address sender, bytes calldata message) external;
}

interface ILzEndpoint {
    function inboundNonce(address receiver, uint32 srcEid, bytes32 sender) external view returns (uint64);
    function getReceiveLibrary(address receiver, uint32 srcEid) external view returns (address lib, bool isDefault);
    function verify(ILzApp.Origin calldata origin, address receiver, bytes32 payloadHash) external;
    function lzReceive(
        ILzApp.Origin calldata origin,
        address receiver,
        bytes32 guid,
        bytes calldata message,
        bytes calldata extra
    ) external payable;
}

interface ILzApp {
    struct Origin {
        uint32 srcEid;
        bytes32 sender;
        uint64 nonce;
    }

    function lzReceive(
        Origin calldata origin,
        bytes32 guid,
        bytes calldata message,
        address executor,
        bytes calldata extra
    ) external payable;
}

/// @dev Delivers a message with a fixed amount of gas, the way the Teleporter messenger and the LZ executor do
contract Messenger is Test {
    function deliver(address from, address app, bytes calldata data, uint256 gasLimit) external returns (bool ok) {
        vm.prank(from);
        (ok, ) = app.call{gas: gasLimit}(data);
    }
}

/// @dev A trader contract that tries to get back in while it is being paid
contract ReentrantTrader {
    IPortfolioFlow immutable pm;
    bool public reentered;

    constructor(address _pm) {
        pm = IPortfolioFlow(_pm);
    }

    receive() external payable {
        (reentered, ) = address(pm).call{value: msg.value}(
            abi.encodeCall(pm.depositNative, (payable(address(this)), IPortfolioBridge.BridgeProvider.LZ))
        );
    }
}

/// @dev Deposits and withdrawals on Avalanche through the live ICM and LayerZero apps, with the upgraded PortfolioMain
///      and PortfolioBridgeMain. Run with AVAX_RPC set, the tests are skipped without it:
///        AVAX_RPC=<avalanche rpc> forge test --match-path test/PortfolioFlowFork.t.sol
///      Deposits are sent for real over LayerZero. ICM deposits need Avalanche's warp precompile, which forge lacks.
///      Withdrawals enter at the bridge apps, as if the messenger delivered them.
contract PortfolioFlowForkTest is YieldForkBase {
    IPortfolioFlow constant FLOW = IPortfolioFlow(0x1FD108cf42A59c635bD4703b8DbC8a741ff834Be);
    address constant ICM_APP = 0xBDBE290dAbBd252E1a1940c54C5A5458d0Bba33b;
    address constant LZ_APP = 0x29C1160f14084939F35Ae556a95B80EBcAFE7fa1;
    address constant TELEPORTER = 0x253b2784c75e510dD0fF1da844684a1aC0aa5fcf;
    address constant LZ_ENDPOINT = 0x1a44076050125825900e736c501f859c50fE728c;
    uint32 constant L1_CHAIN = 432204;
    // planned limit for withdrawals to Avalanche on both bridges, it was 500k on 16 Dec 2026
    uint256 constant PROD_GAS = 700_000;

    Messenger messenger;
    uint256 owed;
    mapping(address => uint256) l1Balance;

    function _symbols() internal pure returns (bytes32[6] memory) {
        return [AVAX, USDC, USDT, BTC, ETH, EURC];
    }

    // ---------------------------------------------------------------- withdrawals

    function test_fork_withdraw_icm_allTokens() public {
        messenger = new Messenger();
        for (uint256 i = 0; i < 6; i++) _plainWithdraw(_symbols()[i], true);
    }

    function test_fork_withdraw_lz_allTokens() public {
        messenger = new Messenger();
        for (uint256 i = 0; i < 6; i++) _plainWithdraw(_symbols()[i], false);
    }

    function _plainWithdraw(bytes32 symbol, bool icm) internal {
        uint256 quantity = _idle(symbol) / 3;
        address token = _token(symbol);
        uint256 before = UtilsLibrary.getBalance(token, trader);
        assertTrue(_deliver(icm, _message(symbol, quantity, 0), PROD_GAS), "delivered");
        assertEq(UtilsLibrary.getBalance(token, trader) - before, quantity, "paid in full");
    }

    /// @dev A withdrawal that needs staked funds has to fit in the gas prod gives it
    /// forge-config: default.isolate = true
    function test_fork_withdrawGas_aaveV3() public {
        _withdrawGas(AaveYieldAdapter.Venue.AAVE_V3);
    }

    /// forge-config: default.isolate = true
    function test_fork_withdrawGas_aaveV4() public {
        _withdrawGas(AaveYieldAdapter.Venue.AAVE_V4);
    }

    /// forge-config: default.isolate = true
    function test_fork_withdrawGas_benqi() public {
        _withdrawGas(AaveYieldAdapter.Venue.BENQI);
    }

    /// forge-config: default.isolate = true
    function test_fork_withdrawGas_notStaked() public {
        _withdrawGas(AaveYieldAdapter.Venue.NONE);
    }

    function _withdrawGas(AaveYieldAdapter.Venue venue) internal {
        messenger = new Messenger();
        uint256 worst;
        for (uint256 i = 0; i < 6; i++) {
            bytes32 symbol = _symbols()[i];
            uint256 quantity = _idle(symbol) / 2;
            if (venue != AaveYieldAdapter.Venue.NONE) {
                if (venue == AaveYieldAdapter.Venue.AAVE_V3) {
                    _setV3SupplyCap(symbol == AVAX ? WAVAX : _token(symbol), 0);
                }
                _route(symbol, venue);
                _setStake(symbol, 9000);
                _rebalance(symbol);
                vm.warp(block.timestamp + 1 days);
            }
            bytes memory message = _message(symbol, quantity, 0);
            uint256 icm = _gasNeeded(true, message);
            uint256 lz = _gasNeeded(false, message);
            emit log_named_decimal_uint(string(abi.encodePacked("icm ", symbol)), icm, 3);
            emit log_named_decimal_uint(string(abi.encodePacked("lz  ", symbol)), lz, 3);
            if (icm > worst) worst = icm;
            if (lz > worst) worst = lz;
        }
        assertLe(worst, PROD_GAS, "does not fit in the prod gas limit");
    }

    /// @dev Smallest gas limit that works, to the nearest 5k
    function _gasNeeded(bool icm, bytes memory message) internal returns (uint256) {
        uint256 low = 50_000;
        uint256 high = 3_000_000;
        while (high - low > 5_000) {
            uint256 mid = (low + high) / 2;
            uint256 snapshot = vm.snapshotState();
            bool ok = _deliver(icm, message, mid);
            vm.revertToState(snapshot);
            ok ? high = mid : low = mid;
        }
        return high;
    }

    /// @dev Not enough gas only delays a withdrawal, the same message works once it is retried with more
    /// forge-config: default.isolate = true
    function test_fork_withdraw_retryAfterLowGas() public {
        messenger = new Messenger();
        _route(USDC, AaveYieldAdapter.Venue.AAVE_V3);
        _setStake(USDC, 9000);
        _rebalance(USDC);
        uint256 quantity = _idle(USDC) * 3;
        uint256 principal = adapter.principalStaked(_token(USDC));
        bytes memory message = _message(USDC, quantity, 0);
        assertFalse(_deliver(true, message, 200_000), "too little gas");
        assertEq(adapter.principalStaked(_token(USDC)), principal, "nothing changed");
        assertTrue(_deliver(true, message, 3_000_000), "retried");
        assertEq(IERC20(_token(USDC)).balanceOf(trader), quantity, "paid in full");
    }

    /// @dev The airdrop is skipped without an error when under 60k gas is left, so it has to fit as well
    /// forge-config: default.isolate = true
    function test_fork_withdraw_gasAirdrop_aaveV3() public {
        _airdrop(AaveYieldAdapter.Venue.AAVE_V3);
    }

    /// forge-config: default.isolate = true
    function test_fork_withdraw_gasAirdrop_benqi() public {
        _airdrop(AaveYieldAdapter.Venue.BENQI);
    }

    function _airdrop(AaveYieldAdapter.Venue venue) internal {
        messenger = new Messenger();
        vm.deal(bridge, 10 ether);
        _route(USDC, venue);
        _setStake(USDC, 9000);
        _rebalance(USDC);
        vm.warp(block.timestamp + 1 days);
        uint8 option = uint8(1 << uint8(IPortfolio.Options.GASAIRDROP));
        bytes memory message = _message(USDC, _idle(USDC) * 3, option);

        uint256 low = 50_000;
        uint256 high = 3_000_000;
        while (high - low > 5_000) {
            uint256 mid = (low + high) / 2;
            uint256 snapshot = vm.snapshotState();
            bool airdropped = _deliver(true, message, mid) && trader.balance > 0;
            vm.revertToState(snapshot);
            airdropped ? high = mid : low = mid;
        }
        emit log_named_decimal_uint("gas needed with airdrop", high, 3);
        assertLe(high, PROD_GAS, "airdrop skipped at the prod gas limit");
    }

    function test_fork_withdraw_onlyFromTheL1_icm() public {
        messenger = new Messenger();
        bytes memory message = _message(USDC, 1e6, 0);
        (, bytes32 chain, bytes32 remote) = IIcmApp(ICM_APP).remoteChainIDs(L1_CHAIN);
        address sender = address(uint160(uint256(remote)));
        _refused(trader, ICM_APP, abi.encodeCall(IIcmApp.receiveTeleporterMessage, (chain, sender, message)));
        _refused(TELEPORTER, ICM_APP, abi.encodeCall(IIcmApp.receiveTeleporterMessage, (chain, trader, message)));
        _refused(TELEPORTER, ICM_APP, abi.encodeCall(IIcmApp.receiveTeleporterMessage, (remote, sender, message)));
        // skipping the apps
        _refused(trader, bridge, abi.encodeWithSignature("processPayload(uint8,uint32,bytes)", 2, L1_CHAIN, message));
        _refused(trader, address(PM), abi.encodeCall(PM.processXFerPayload, (_xfer(USDC, 1e6))));
    }

    function test_fork_withdraw_onlyFromTheL1_lz() public {
        messenger = new Messenger();
        bytes memory message = _message(USDC, 1e6, 0);
        (, bytes32 chain, bytes32 remote) = IIcmApp(LZ_APP).remoteChainIDs(L1_CHAIN);
        uint32 eid = uint32(uint256(chain));
        _refused(trader, LZ_APP, _lzCall(eid, remote, message));
        _refused(LZ_ENDPOINT, LZ_APP, _lzCall(eid, bytes32(uint256(uint160(trader))), message));
    }

    function _refused(address from, address target, bytes memory data) internal {
        assertFalse(messenger.deliver(from, target, data, 3_000_000), "accepted");
        assertEq(IERC20(_token(USDC)).balanceOf(trader), 0, "nothing paid");
    }

    /// @dev Getting paid native from yield must not let the receiver back into the portfolio
    function test_fork_withdraw_reentrancy() public {
        messenger = new Messenger();
        trader = address(new ReentrantTrader(address(PM)));
        _route(AVAX, AaveYieldAdapter.Venue.BENQI);
        _setStake(AVAX, 9000);
        _rebalance(AVAX);
        uint256 quantity = _idle(AVAX) * 2;
        assertTrue(_deliver(true, _message(AVAX, quantity, 0), 3_000_000), "delivered");
        assertFalse(ReentrantTrader(payable(trader)).reentered(), "reentered");
        assertGe(trader.balance + _dust(AVAX), quantity, "paid once, in full");
    }

    function testFuzz_fork_withdraw_badMessages(bytes calldata message) public {
        messenger = new Messenger();
        uint256 before = _balance(USDC) + _balance(AVAX);
        _deliver(true, message, 3_000_000);
        assertEq(_balance(USDC) + _balance(AVAX), before, "garbage moved funds");
    }

    // ---------------------------------------------------------------- deposits

    function test_fork_deposit_allTokens() public {
        for (uint256 i = 0; i < 6; i++) {
            bytes32 symbol = _symbols()[i];
            _deposit(symbol, FLOW.getMinDepositAmount(symbol) * 5);
        }
    }

    /// forge-config: default.fuzz.runs = 64
    function testFuzz_fork_deposit(uint256 tokenSeed, uint256 amount) public {
        bytes32 symbol = _symbols()[tokenSeed % 6];
        uint256 min = FLOW.getMinDepositAmount(symbol);
        _deposit(symbol, bound(amount, min + 1, min * 1e6));
    }

    /// @dev Sends a real LayerZero deposit. What the L1 is told must match what the portfolio received
    function _deposit(bytes32 symbol, uint256 quantity) internal returns (uint256 credited) {
        uint256 balance = _balance(symbol);
        uint256 fees = PM.bridgeFeeCollected(symbol);
        (uint256 bridgeFee, , ) = FLOW.bridgeParams(symbol);
        credited = quantity - bridgeFee;

        vm.recordLogs();
        _sendDeposit(symbol, _token(symbol), quantity);
        _checkSent(symbol, credited);
        assertEq(_balance(symbol) - balance, quantity, "portfolio received");
        assertEq(PM.bridgeFeeCollected(symbol) - fees, bridgeFee, "fee kept");
    }

    function _sendDeposit(bytes32 symbol, address token, uint256 quantity) internal {
        uint256 fee = FLOW.getNativeBridgeFee(IPortfolioBridge.BridgeProvider.LZ);
        vm.deal(trader, fee + (token == address(0) ? quantity : 0));
        if (token != address(0)) deal(token, trader, quantity);
        vm.startPrank(trader);
        if (token == address(0)) {
            FLOW.depositNative{value: fee + quantity}(payable(trader), IPortfolioBridge.BridgeProvider.LZ);
        } else {
            IERC20(token).approve(address(PM), quantity);
            FLOW.depositToken{value: fee}(trader, symbol, quantity, IPortfolioBridge.BridgeProvider.LZ);
        }
        vm.stopPrank();
    }

    function _checkSent(bytes32 symbol, uint256 credited) internal {
        (uint256 slot0, address to, bytes32 sentSymbol, uint256 amount) = abi.decode(
            _sentMessage(),
            (uint256, address, bytes32, uint256)
        );
        assertEq(uint8(slot0 >> 8), uint8(IPortfolio.Tx.DEPOSIT), "type");
        assertEq(to, trader, "trader");
        assertEq(sentSymbol, symbol, "symbol");
        assertEq(amount, credited, "L1 credited");
    }

    /// @dev Three users deposit and withdraw over the bridges at random while the keeper moves funds in and out of
    ///      yield. Every withdrawal has to be paid, and the portfolio has to cover what is left on the L1
    /// forge-config: default.fuzz.runs = 24
    function testFuzz_fork_depositsAndWithdrawals(uint256 seed) public {
        messenger = new Messenger();
        bytes32 symbol = _symbols()[seed % 6];
        address token = _token(symbol);
        // what users hold on the L1, starting with everyone already in prod
        owed = _idle(symbol);
        uint256 maxDeposit = owed / 2 + FLOW.getMinDepositAmount(symbol) * 2;
        bool benqi = (seed / 6) % 2 == 0;
        _route(symbol, benqi ? AaveYieldAdapter.Venue.BENQI : AaveYieldAdapter.Venue.AAVE_V3);
        if (!benqi) _setV3SupplyCap(token == address(0) ? WAVAX : token, 0);

        for (uint256 step = 0; step < 25; step++) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            uint256 amount = r >> 16;
            trader = [makeAddr("alice"), makeAddr("bob"), makeAddr("carol")][(r >> 8) % 3];
            if (r % 4 == 0) {
                uint256 credited = _deposit(symbol, bound(amount, FLOW.getMinDepositAmount(symbol) + 1, maxDeposit));
                l1Balance[trader] += credited;
                owed += credited;
            } else if (r % 4 == 1) {
                if (l1Balance[trader] > 0) _bridgeOut(symbol, bound(amount, 1, l1Balance[trader]), r % 8 < 4, benqi);
            } else if (r % 4 == 2) {
                _setStake(symbol, uint16(bound(amount, 0, 10000)));
                vm.prank(keeper);
                try adapter.rebalanceYield(symbol) {} catch {}
            } else {
                vm.warp(block.timestamp + bound(amount, 1, 7 days));
            }
            assertGe(
                _idle(symbol) + adapter.principalStaked(token) + _dust(symbol) + step * 2,
                owed,
                "users covered"
            );
        }
    }

    function _bridgeOut(bytes32 symbol, uint256 quantity, bool icm, bool benqi) internal {
        uint256 idle = _idle(symbol);
        // covered by test_fork_benqi_dustShortfall
        if (benqi && quantity > idle && quantity - idle <= _dust(symbol)) return;
        address token = _token(symbol);
        uint256 before = UtilsLibrary.getBalance(token, trader);
        assertTrue(_deliver(icm, _message(symbol, quantity, 0), 3_000_000), "withdrawal delivered");
        assertGe(UtilsLibrary.getBalance(token, trader) - before + _dust(symbol), quantity, "user paid");
        l1Balance[trader] -= quantity;
        owed -= quantity;
    }

    // ---------------------------------------------------------------- helpers

    /// @dev Same layout as PortfolioBridgeMain._packXferMessage
    function _message(bytes32 symbol, uint256 quantity, uint8 options) internal returns (bytes memory) {
        uint256 slot0 = (uint256(uint144(bytes18(bytes1(options)))) << 112) |
            (block.timestamp << 80) |
            (uint256(++nonce) << 16) |
            (uint256(uint8(IPortfolio.Tx.WITHDRAW)) << 8);
        return abi.encode(slot0, bytes32(uint256(uint160(trader))), symbol, quantity);
    }

    function _deliver(bool icm, bytes memory message, uint256 gasLimit) internal returns (bool) {
        (, bytes32 chain, bytes32 remote) = IIcmApp(icm ? ICM_APP : LZ_APP).remoteChainIDs(L1_CHAIN);
        if (!icm) return _deliverLz(uint32(uint256(chain)), remote, message, gasLimit);
        address sender = address(uint160(uint256(remote)));
        bytes memory data = abi.encodeCall(IIcmApp.receiveTeleporterMessage, (chain, sender, message));
        return messenger.deliver(TELEPORTER, ICM_APP, data, gasLimit);
    }

    /// @dev Through the real endpoint, its own work comes out of the same gas limit
    function _deliverLz(uint32 eid, bytes32 sender, bytes memory message, uint256 gasLimit) internal returns (bool) {
        ILzEndpoint endpoint = ILzEndpoint(LZ_ENDPOINT);
        ILzApp.Origin memory origin = ILzApp.Origin(eid, sender, endpoint.inboundNonce(LZ_APP, eid, sender) + 1);
        (address lib, ) = endpoint.getReceiveLibrary(LZ_APP, eid);
        vm.prank(lib);
        endpoint.verify(origin, LZ_APP, keccak256(abi.encodePacked(bytes32(0), message)));
        bytes memory data = abi.encodeCall(ILzEndpoint.lzReceive, (origin, LZ_APP, bytes32(0), message, ""));
        return messenger.deliver(address(this), LZ_ENDPOINT, data, gasLimit);
    }

    function _lzCall(uint32 eid, bytes32 sender, bytes memory message) internal view returns (bytes memory) {
        return
            abi.encodeCall(ILzApp.lzReceive, (ILzApp.Origin(eid, sender, nonce), bytes32(0), message, address(0), ""));
    }

    /// @dev The message is the last 128 bytes of the packet the LayerZero endpoint emits
    function _sentMessage() internal returns (bytes memory message) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter != LZ_ENDPOINT || logs[i].topics[0] != keccak256("PacketSent(bytes,bytes,address)")) {
                continue;
            }
            (bytes memory packet, , ) = abi.decode(logs[i].data, (bytes, bytes, address));
            message = new bytes(128);
            for (uint256 j = 0; j < 128; j++) message[j] = packet[packet.length - 128 + j];
            return message;
        }
        revert("no message sent");
    }
}

interface IPortfolioSubFork {
    function VERSION() external view returns (bytes32);
    function getTokenList() external view returns (bytes32[] memory);
    function getBalance(address owner, bytes32 symbol) external view returns (uint256, uint256, uint8);
    function getTreasury() external view returns (address);
    function tokenTotals(bytes32 symbol) external view returns (uint256);
    function bridgeParams(bytes32 symbol) external view returns (uint256 fee, uint256 ratio, bool used);
    function processXFerPayload(IPortfolio.XFER calldata xfer) external;
    function transferToken(address to, bytes32 symbol, uint256 quantity) external;
    function withdrawToken(
        address from,
        bytes32 to,
        bytes32 symbol,
        uint256 quantity,
        IPortfolioBridge.BridgeProvider bridge,
        uint32 chainId,
        bytes1 options
    ) external;
}

/// @dev Stands in for the L1's native minter precompile, which forge does not have
contract NativeMinter is Test {
    function mintNativeCoin(address to, uint256 amount) external {
        vm.deal(to, to.balance + amount);
    }
}

/// @dev Runs the same random actions on the live L1 contracts and on this repo's versions of them, and compares the
///      results. PortfolioSub and PortfolioBridgeSub were refactored on this branch and should behave the same.
///        DEXALOT_RPC=<dexalot l1 rpc> forge test --match-contract PortfolioSubForkTest
contract PortfolioSubForkTest is Test {
    IPortfolioSubFork constant SUB = IPortfolioSubFork(0xa5C079C1986E2335d83fA2d7282e162958e515D5);
    address constant BRIDGE = 0x246c87368580acd6E9ca46Bf112aD91978389634;
    bytes32 constant IMPL_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    address constant NATIVE_MINTER = 0x0200000000000000000000000000000000000001;

    address[2] users = [makeAddr("alice"), makeAddr("bob")];

    function setUp() public {
        string memory rpc = vm.envOr("DEXALOT_RPC", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
        }
        vm.createSelectFork(rpc);
        vm.rollFork(block.number - 20);
        vm.etch(NATIVE_MINTER, address(new NativeMinter()).code);
        vm.allowCheatcodes(NATIVE_MINTER);
    }

    function test_fork_sub_upgradeKeepsProdState() public {
        bytes32 before = _state();
        _upgradeBoth();
        assertEq(SUB.VERSION(), bytes32("3.0.0"), "upgraded");
        assertEq(_state(), before, "prod state");
    }

    /// forge-config: default.fuzz.runs = 64
    function testFuzz_fork_sub_sameAsLive(uint256 seed) public {
        uint256 snapshot = vm.snapshotState();
        (bytes32 live, uint256 liveOk) = _run(seed);
        vm.revertToState(snapshot);
        _upgradeBoth();
        (bytes32 upgraded, uint256 upgradedOk) = _run(seed);
        assertEq(upgradedOk, liveOk, "same actions succeed");
        assertEq(upgraded, live, "same balances and messages");
    }

    function _run(uint256 seed) internal returns (bytes32 digest, uint256 succeeded) {
        bytes32[] memory symbols = SUB.getTokenList();
        vm.recordLogs();
        for (uint256 step = 0; step < 12; step++) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            bytes32 symbol = symbols[(r >> 8) % symbols.length];
            address user = users[(r >> 40) % 2];
            (, uint256 available, ) = SUB.getBalance(user, symbol);
            uint256 amount = bound(r >> 48, 0, available + available / 10 + 1);
            bool ok;
            if (step < 4 || r % 3 == 0) {
                // a deposit arriving from the mainnet
                amount = bound(r >> 48, 1, 1e22);
                vm.prank(BRIDGE);
                (ok, ) = address(SUB).call(abi.encodeCall(SUB.processXFerPayload, (_depositOf(user, symbol, amount))));
            } else if (r % 3 == 1) {
                vm.prank(user);
                (ok, ) = address(SUB).call(
                    abi.encodeCall(SUB.transferToken, (users[(r >> 41) % 2], symbol, amount))
                );
            } else {
                ok = _withdraw(user, symbol, amount, r);
            }
            if (ok) succeeded |= 1 << step;
            digest = keccak256(abi.encode(digest, _userState(symbol)));
        }
        digest = keccak256(abi.encode(digest, _packets()));
    }

    function _withdraw(address user, bytes32 symbol, uint256 amount, uint256 r) internal returns (bool ok) {
        uint32 chainId = [uint32(43114), 42161, 8453][(r >> 16) % 3];
        bytes32 to = bytes32(uint256(uint160(user)));
        bytes memory data = abi.encodeCall(
            SUB.withdrawToken,
            (user, to, symbol, amount, IPortfolioBridge.BridgeProvider.LZ, chainId, bytes1(uint8((r >> 24) % 4)))
        );
        vm.prank(user);
        (ok, ) = address(SUB).call(data);
    }

    function _depositOf(address user, bytes32 symbol, uint256 amount) internal view returns (IPortfolio.XFER memory) {
        return
            IPortfolio.XFER(
                1,
                IPortfolio.Tx.DEPOSIT,
                bytes32(uint256(uint160(user))),
                symbol,
                amount,
                block.timestamp,
                bytes18(0)
            );
    }

    function _userState(bytes32 symbol) internal view returns (bytes memory state) {
        address[3] memory accounts = [users[0], users[1], SUB.getTreasury()];
        for (uint256 i = 0; i < 3; i++) {
            (uint256 total, uint256 available, ) = SUB.getBalance(accounts[i], symbol);
            (uint256 alot, , ) = SUB.getBalance(accounts[i], "ALOT");
            state = abi.encode(state, total, available, alot, accounts[i].balance);
        }
        state = abi.encode(state, SUB.tokenTotals(symbol));
    }

    function _state() internal view returns (bytes32 digest) {
        bytes32[] memory symbols = SUB.getTokenList();
        for (uint256 i = 0; i < symbols.length; i++) {
            (uint256 fee, uint256 ratio, bool used) = SUB.bridgeParams(symbols[i]);
            digest = keccak256(abi.encode(digest, symbols[i], fee, ratio, used, _userState(symbols[i])));
        }
    }

    /// @dev Everything handed to LayerZero
    function _packets() internal returns (bytes32 digest) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] == keccak256("PacketSent(bytes,bytes,address)")) {
                digest = keccak256(abi.encode(digest, logs[i].data));
            }
        }
    }

    function _upgradeBoth() internal {
        address sub = vm.deployCode("PortfolioSub.sol:PortfolioSub");
        address bridge = vm.deployCode("PortfolioBridgeSub.sol:PortfolioBridgeSub");
        vm.store(address(SUB), IMPL_SLOT, bytes32(uint256(uint160(sub))));
        vm.store(BRIDGE, IMPL_SLOT, bytes32(uint256(uint160(bridge))));
    }
}

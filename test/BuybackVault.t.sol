// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {TransparentUpgradeableProxy} from "@openzeppelin-v5/proxy/transparent/TransparentUpgradeableProxy.sol";

import {BuybackVault} from "contracts/BuybackVault.sol";
import {MockPortfolioLedger} from "test/mock/MockPortfolioLedger.sol";

/// @dev Stands in for TradePairs: one function the dispatcher may forward, one that reverts, one view
contract MockTarget {
    uint256 public calls;
    address public lastSender;

    error Boom(uint256 code);

    function placeOrder(uint256 _x) external returns (uint256) {
        ++calls;
        lastSender = msg.sender;
        return _x * 2;
    }

    function alwaysReverts() external pure {
        revert Boom(42);
    }

    function bigReturn() external pure returns (uint256[] memory out) {
        out = new uint256[](16); // >64 bytes, so the return clobbers the free memory pointer
        for (uint256 i = 0; i < 16; ++i) out[i] = i + 1;
    }
}

contract BuybackVaultTest is Test {
    BuybackVault public vault;
    MockPortfolioLedger public portfolio;
    MockTarget public target;

    address internal constant PROXY_OWNER = address(0xAD1);
    address internal constant BURNER = address(0xB0DE);
    address internal constant DISTRIBUTOR = address(0xD157);
    address internal constant CONVERTER = address(0xC0FFEE);
    address internal constant TREASURER = address(0x77EA);
    address internal constant ANYONE = address(0xA11CE);
    uint32 internal constant BURN_CHAIN = 43114;

    bytes32 internal constant ALOT = bytes32("ALOT");
    bytes32 internal constant USDC = bytes32("USDC");

    address internal implementation;

    function setUp() public {
        portfolio = new MockPortfolioLedger();
        portfolio.addToken(ALOT, 18);
        portfolio.addToken(USDC, 6);
        target = new MockTarget();

        implementation = address(new BuybackVault(BURNER, BURN_CHAIN));
        bytes memory data = abi.encodeCall(BuybackVault.initialize, (address(portfolio), DISTRIBUTOR, address(this)));
        vault = BuybackVault(payable(address(new TransparentUpgradeableProxy(implementation, PROXY_OWNER, data))));

        vault.grantRole(vault.CONVERTER_ROLE(), CONVERTER);
        vault.grantRole(vault.TREASURER_ROLE(), TREASURER);
        vault.setTrustedContract(address(target), true);
        vault.setWhitelistedFunctions(_one(MockTarget.placeOrder.selector), _one(address(target)));
    }

    function _one(bytes4 _s) internal pure returns (bytes4[] memory a) {
        a = new bytes4[](1);
        a[0] = _s;
    }

    function _one(address _a) internal pure returns (address[] memory a) {
        a = new address[](1);
        a[0] = _a;
    }

    // ----------------------------------------------------------------------------------------------
    // deployment
    // ----------------------------------------------------------------------------------------------

    function test_Constructor_RevertIf_ZeroBurnerOrChainId() public {
        vm.expectRevert(bytes("BV-ZADDR-01"));
        new BuybackVault(address(0), BURN_CHAIN);
        vm.expectRevert(bytes("BV-ZCID-01"));
        new BuybackVault(BURNER, 0);
    }

    function test_Implementation_CannotBeInitialized() public {
        vm.expectRevert();
        BuybackVault(payable(implementation)).initialize(address(portfolio), DISTRIBUTOR, address(this));
    }

    function test_Initialize_State() public view {
        assertEq(vault.burner(), BURNER);
        assertEq(vault.burnChainId(), BURN_CHAIN);
        assertEq(address(vault.portfolio()), address(portfolio));
        assertEq(vault.incentiveDistributor(), DISTRIBUTOR);
        assertEq(vault.VERSION(), bytes32("1.0.2"));
    }

    // ----------------------------------------------------------------------------------------------
    // burn leg
    // ----------------------------------------------------------------------------------------------

    /// @dev The recipient and chain are fixed at deployment and no input can redirect them
    function testFuzz_BurnAlot_AlwaysRoutesToTheImmutableBurner(uint96 _funded, uint96 _amount) public {
        uint256 funded = bound(uint256(_funded), 1, 1e24);
        uint256 amount = bound(uint256(_amount), 1, funded);
        portfolio.credit(address(vault), ALOT, funded);

        vm.prank(TREASURER);
        vault.burnAlot(amount);

        assertEq(portfolio.lastWithdrawTo(), BURNER, "burn was routed elsewhere");
        assertEq(portfolio.lastWithdrawSymbol(), ALOT);
        assertEq(portfolio.lastWithdrawQuantity(), amount);
        assertEq(portfolio.lastWithdrawChainId(), BURN_CHAIN);
        assertEq(portfolio.balances(address(vault), ALOT), funded - amount, "vault balance wrong");
    }

    /// @dev The amount arriving is net of the bridge fee, so nothing may assume they are equal
    function testFuzz_BurnAlot_ArrivalIsNetOfBridgeFee(uint96 _amount, uint16 _feeBps) public {
        uint256 amount = bound(uint256(_amount), 1e6, 1e24);
        uint256 feeBps = bound(uint256(_feeBps), 0, 5000);
        portfolio.setBridgeFeeBps(feeBps);
        portfolio.credit(address(vault), ALOT, amount);

        vm.prank(TREASURER);
        vault.burnAlot(amount);

        uint256 arrived = portfolio.balances(BURNER, ALOT);
        assertEq(arrived, amount - (amount * feeBps) / 10000, "bridge fee not applied");
        assertLe(arrived, amount, "more arrived than was sent");
    }

    function testFuzz_BurnAlot_OnlyTreasurer(address _caller) public {
        vm.assume(_caller != TREASURER && _caller != PROXY_OWNER);
        portfolio.credit(address(vault), ALOT, 1e18);
        vm.prank(_caller);
        vm.expectRevert();
        vault.burnAlot(1e18);
    }

    function test_BurnAlot_RevertIf_ZeroAmount() public {
        vm.prank(TREASURER);
        vm.expectRevert(bytes("BV-ZAMT-01"));
        vault.burnAlot(0);
    }

    // ----------------------------------------------------------------------------------------------
    // rewards leg
    // ----------------------------------------------------------------------------------------------

    function testFuzz_SendRewards_OnlyToTheConfiguredDistributor(uint96 _amount) public {
        uint256 amount = bound(uint256(_amount), 1, 1e18);
        portfolio.credit(address(vault), USDC, amount);

        vm.prank(TREASURER);
        vault.sendRewards(USDC, amount);

        assertEq(portfolio.balances(DISTRIBUTOR, USDC), amount);
        assertEq(portfolio.balances(address(vault), USDC), 0);
    }

    function test_SendRewards_RevertIf_DistributorUnset() public {
        vault.setIncentiveDistributor(address(0));
        portfolio.credit(address(vault), USDC, 1e6);
        vm.prank(TREASURER);
        vm.expectRevert(bytes("BV-IDNS-01"));
        vault.sendRewards(USDC, 1e6);
    }

    // ----------------------------------------------------------------------------------------------
    // dispatcher
    // ----------------------------------------------------------------------------------------------

    /// @dev The vault must be msg.sender at the target, which is what makes it the trader on TradePairs
    function testFuzz_Dispatcher_ForwardsAsTheVault(uint128 _x) public {
        bytes memory data = abi.encodeCall(MockTarget.placeOrder, (uint256(_x)));
        vm.prank(CONVERTER);
        (bool ok, bytes memory ret) = address(vault).call(data);
        assertTrue(ok);
        assertEq(abi.decode(ret, (uint256)), uint256(_x) * 2, "return data not bubbled");
        assertEq(target.lastSender(), address(vault), "target did not see the vault as sender");
    }

    function testFuzz_Dispatcher_RejectsNonConverter(address _caller) public {
        vm.assume(_caller != CONVERTER && _caller != PROXY_OWNER);
        bytes memory data = abi.encodeCall(MockTarget.placeOrder, (1));
        vm.prank(_caller);
        (bool ok, ) = address(vault).call(data);
        assertFalse(ok, "non converter reached the dispatcher");
    }

    /// @dev Any selector that was not explicitly whitelisted must be refused
    function testFuzz_Dispatcher_RejectsUnwhitelistedSelector(bytes4 _selector) public {
        vm.assume(_selector != MockTarget.placeOrder.selector);
        // the fuzzer seeds selectors from the vault's bytecode; those hit real functions, not the dispatcher
        vm.assume(!_isVaultFunction(_selector));
        vm.prank(CONVERTER);
        (bool ok, bytes memory ret) = address(vault).call(abi.encodePacked(_selector, uint256(1)));
        assertFalse(ok);
        assertEq(_reason(ret), "BV-FSNW-01");
    }

    function test_Dispatcher_RevertIf_CalldataTooShort() public {
        vm.prank(CONVERTER);
        (bool ok, bytes memory ret) = address(vault).call(hex"aabb");
        assertFalse(ok);
        assertEq(_reason(ret), "BV-CDTS-01");
    }

    /// @dev A custom error from the target must survive the dispatcher unchanged
    function test_Dispatcher_BubblesCustomErrorFromTarget() public {
        vault.setWhitelistedFunctions(_one(MockTarget.alwaysReverts.selector), _one(address(target)));
        vm.prank(CONVERTER);
        (bool ok, bytes memory ret) = address(vault).call(abi.encodeCall(MockTarget.alwaysReverts, ()));
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(MockTarget.Boom.selector, 42), "revert data was mangled");
    }

    /// @dev Returns larger than 64 bytes overwrite the free memory pointer, which is only safe because
    /// _returnData terminates immediately. Exercise that path explicitly.
    function test_Dispatcher_ReturnsLargePayloadIntact() public {
        vault.setWhitelistedFunctions(_one(MockTarget.bigReturn.selector), _one(address(target)));
        vm.prank(CONVERTER);
        (bool ok, bytes memory ret) = address(vault).call(abi.encodeCall(MockTarget.bigReturn, ()));
        assertTrue(ok);
        uint256[] memory out = abi.decode(ret, (uint256[]));
        assertEq(out.length, 16);
        for (uint256 i = 0; i < 16; ++i) assertEq(out[i], i + 1);
    }

    // ----------------------------------------------------------------------------------------------
    // whitelist administration
    // ----------------------------------------------------------------------------------------------

    function test_SetWhitelistedFunction_RevertIf_TargetNotTrusted() public {
        vm.expectRevert(bytes("BV-IVTC-01"));
        vault.setWhitelistedFunctions(_one(bytes4(0x11223344)), _one(address(0xDEAD)));
    }

    function test_SetWhitelistedFunction_RevertIf_AlreadyBoundElsewhere() public {
        MockTarget other = new MockTarget();
        vault.setTrustedContract(address(other), true);
        vm.expectRevert(bytes("BV-SEAO-01"));
        vault.setWhitelistedFunctions(_one(MockTarget.placeOrder.selector), _one(address(other)));
    }

    function test_RemoveWhitelistedFunction() public {
        vault.removeWhitelistedFunction(MockTarget.placeOrder.selector);
        assertEq(vault.whitelistedFunctions(MockTarget.placeOrder.selector), address(0));
        vm.expectRevert(bytes("BV-FSNW-01"));
        vault.removeWhitelistedFunction(MockTarget.placeOrder.selector);
    }

    function testFuzz_OnlyAdminCanConfigure(address _caller) public {
        vm.assume(_caller != address(this) && _caller != PROXY_OWNER);
        vm.startPrank(_caller);
        vm.expectRevert();
        vault.setPortfolio(_caller);
        vm.expectRevert();
        vault.setIncentiveDistributor(_caller);
        vm.expectRevert();
        vault.setTrustedContract(_caller, true);
        vm.expectRevert();
        vault.removeWhitelistedFunction(MockTarget.placeOrder.selector);
        vm.stopPrank();
    }

    function _isVaultFunction(bytes4 _selector) internal view returns (bool) {
        bytes4[25] memory selectors = [
            vault.CONVERTER_ROLE.selector,
            vault.DEFAULT_ADMIN_ROLE.selector,
            vault.TREASURER_ROLE.selector,
            vault.VERSION.selector,
            vault.burnAlot.selector,
            vault.burnChainId.selector,
            vault.burner.selector,
            vault.getRoleAdmin.selector,
            vault.grantRole.selector,
            vault.hasRole.selector,
            vault.incentiveDistributor.selector,
            vault.initialize.selector,
            vault.portfolio.selector,
            vault.removeWhitelistedFunction.selector,
            vault.renounceRole.selector,
            vault.revokeRole.selector,
            vault.sendRewards.selector,
            vault.setIncentiveDistributor.selector,
            vault.setPortfolio.selector,
            vault.setTrustedContract.selector,
            vault.setWhitelistedFunctions.selector,
            vault.supportsInterface.selector,
            vault.trustedContracts.selector,
            vault.whitelistedFunctions.selector,
            bytes4(0x4f1ef286) // upgradeToAndCall on the transparent proxy
        ];
        for (uint256 i = 0; i < selectors.length; ++i) {
            if (selectors[i] == _selector) return true;
        }
        return false;
    }

    function _reason(bytes memory _ret) internal pure returns (string memory) {
        if (_ret.length < 68) return "";
        bytes memory trimmed = new bytes(_ret.length - 4);
        for (uint256 i = 4; i < _ret.length; ++i) trimmed[i - 4] = _ret[i];
        return abi.decode(trimmed, (string));
    }
}

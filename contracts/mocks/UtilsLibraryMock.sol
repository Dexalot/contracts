// SPDX-License-Identifier: MIT

pragma solidity ^0.8.17;

import "../library/UtilsLibrary.sol";

/**
 * @title Mock contract to test UtilsLibrary.sol
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

contract UtilsLibraryMock {
    receive() external payable {}

    function decimalsOk(uint256 value, uint8 decimals, uint8 displayDecimals) external pure returns (bool) {
        return UtilsLibrary.decimalsOk(value, decimals, displayDecimals);
    }

    function getRemainingQuantity(uint256 _quantity, uint256 _quantityFilled) external pure returns (uint256) {
        return UtilsLibrary.getRemainingQuantity(_quantity, _quantityFilled);
    }

    function getOutgoingDetails(
        ITradePairs.Side _orderSide,
        bytes32 _quoteSymbol,
        bytes32 _baseSymbol,
        uint8 _baseDecimals,
        uint256 _price,
        uint256 _quantity
    ) external pure returns (bytes32 outSymbol, uint256 outAmount) {
        return UtilsLibrary.getOutgoingDetails(_orderSide, _quoteSymbol, _baseSymbol, _baseDecimals, _price, _quantity);
    }

    function uint256ToAddress(uint256 _addressAs256) external pure returns (address) {
        return UtilsLibrary.uint256ToAddress(_addressAs256);
    }

    function addressToUint256(address _address) external pure returns (uint256) {
        return UtilsLibrary.addressToUint256(_address);
    }

    function canCancel(
        uint256 _quantity,
        uint256 _quantityFilled,
        ITradePairs.Status _orderStatus
    ) external pure returns (bool) {
        return UtilsLibrary.canCancel(_quantity, _quantityFilled, _orderStatus);
    }

    function floor(uint256 _a, uint256 _m) external pure returns (uint256) {
        return UtilsLibrary.floor(_a, _m);
    }

    function getFee(uint256 _amount, uint256 _rate) external pure returns (uint256) {
        return UtilsLibrary.getFee(_amount, _rate);
    }

    function min(uint256 _a, uint256 _b) external pure returns (uint256) {
        return UtilsLibrary.min(_a, _b);
    }

    function max(uint256 _a, uint256 _b) external pure returns (uint256) {
        return UtilsLibrary.max(_a, _b);
    }

    function bytes32ToString(bytes32 _bytes32) external pure returns (string memory) {
        return UtilsLibrary.bytes32ToString(_bytes32);
    }

    function stringToBytes32(string memory _string) external pure returns (bytes32) {
        return UtilsLibrary.stringToBytes32(_string);
    }

    function addressToBytes32(address _addr) external pure returns (bytes32) {
        return UtilsLibrary.addressToBytes32(_addr);
    }

    function bytes32ToAddress(bytes32 _bytes32) external pure returns (address) {
        return UtilsLibrary.bytes32ToAddress(_bytes32);
    }

    function isOptionSet(bytes1 _options, uint8 _bit) external pure returns (bool) {
        return UtilsLibrary.isOptionSet(_options, _bit);
    }

    function truncateQuantity(
        uint256 _quantity,
        uint8 _fromDecimals,
        uint8 _toDecimals
    ) external pure returns (uint256) {
        return UtilsLibrary.truncateQuantity(_quantity, _fromDecimals, _toDecimals);
    }

    function getIdForToken(bytes32 _symbol, uint32 _srcChainId) external pure returns (bytes32) {
        return UtilsLibrary.getIdForToken(_symbol, _srcChainId);
    }

    function getBalance(address _token, address _account) external view returns (uint256) {
        return UtilsLibrary.getBalance(_token, _account);
    }

    function sendNative(address _to, uint256 _amount) external {
        UtilsLibrary.sendNative(_to, _amount);
    }

    function sendNative(address _to, uint256 _amount, UtilsLibrary.NativeTransferError _errorType) external {
        UtilsLibrary.sendNative(_to, _amount, _errorType);
    }

    function maxRoundingDust(uint8 _decimals) external pure returns (uint256) {
        return UtilsLibrary.maxRoundingDust(_decimals);
    }

    function getQuoteAmount(uint8 _baseDecimals, uint256 _price, uint256 _quantity) external pure returns (uint256) {
        return UtilsLibrary.getQuoteAmount(_baseDecimals, _price, _quantity);
    }

    address[] private _testAddrArray;

    function scaleQuantity(
        uint256 _quantity,
        uint8 _fromDecimals,
        uint8 _toDecimals
    ) external pure returns (uint256) {
        return UtilsLibrary.scaleQuantity(_quantity, _fromDecimals, _toDecimals);
    }

    function checkNonZero(address _addr) external pure {
        UtilsLibrary.checkNonZero(_addr);
    }

    function checkNonZeroAmount(uint256 _amount) external pure {
        UtilsLibrary.checkNonZeroAmount(_amount);
    }

    function testRemoveFromAddressArray(
        address[] calldata _seed,
        address _item
    ) external returns (address[] memory) {
        delete _testAddrArray;
        for (uint256 i = 0; i < _seed.length; ++i) {
            _testAddrArray.push(_seed[i]);
        }
        UtilsLibrary.removeFromAddressArray(_testAddrArray, _item);
        return _testAddrArray;
    }

    function bubbleRevert(bytes memory _reason) external pure {
        UtilsLibrary.bubbleRevert(_reason);
    }

    function slice(bytes memory _bytes, uint256 _start, uint256 _length) external pure returns (bytes memory) {
        return UtilsLibrary.slice(_bytes, _start, _length);
    }
}

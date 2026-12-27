// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @notice Minimal interface for active/fallback PrincipalAccountFactory kernel validation (#215, #216).
interface IPrincipalKernelFactory {
    function isProtectedKernel(address account) external view returns (bool);
}

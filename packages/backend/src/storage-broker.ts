/**
 * Portable SERVER-ONLY Google Drive broker and owner-bound workspace service.
 *
 * This module deliberately does not expose any direct, unverified OAuth-code
 * exchange or connection-secret resolver. The host supplies an independently
 * verified Luth session and registered client callback through a closure.
 * Never load this entrypoint into a browser bundle or expose its SQL query
 * function through HTTP.
 */
export {
  createGoogleDriveAuthorizationRequest,
  verifyGoogleDriveAuthorizationState,
  completeGoogleDriveAuthorizationCallback,
} from './core/googleDriveOAuthCore.js';
export type {
  GoogleDriveOAuthSecurity,
  GoogleDriveAuthorizationRequest,
  GoogleDriveAuthorizationState,
} from './core/googleDriveOAuthCore.js';
export {
  listUserStorageConnections,
  listGoogleDriveFoldersForConnection,
  createGoogleDriveFolderForConnection,
  renameGoogleDriveFolderForConnection,
  selectGoogleDriveRootFolder,
  getGoogleDriveAccountIdentityForUser,
  testGoogleDriveConnectionForUser,
  createGoogleDriveWorkspaceClient,
} from './core/storageConnectionCore.js';
export type {
  PublicStorageConnection,
} from './core/storageConnectionCore.js';
export {
  writeUserWorkspaceStorageFile,
  readUserWorkspaceStorageFile,
  listUserWorkspaceStorageFiles,
  deleteUserWorkspaceStorageFile,
  deleteUserWorkspaceStorageFolder,
} from './core/storageConnectionRuntimeCore.js';

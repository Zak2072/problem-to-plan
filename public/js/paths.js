// Shared by the settings window and the server, so both accept the same folder addresses (issue 53).

/** A full folder address: ~/x or /x, and on Windows C:\x, C:/x or \\server\share. Never a relative one. */
export const isFullPath = (p) => /^(~$|~[\\/]|\/|[a-z]:[\\/]|\\\\[^\\/])/i.test(p);

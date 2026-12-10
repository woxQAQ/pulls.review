# The toolchain the desktop app is developed and built with.
#
# Three of the pieces are ordinary: Go compiles the backend, Node and pnpm build the page, bun runs
# the `mygo` CLI. `mygo` itself is not here, because it ships as an npm binary (`mygo-cli`) that
# `pnpm install` already places in the workspace.
#
# On Linux the shell also has to carry the webview (`nix/webview.nix`), because `mygo dev` loads it
# with `dlopen` and a devShell's `PATH` does not affect the loader.
{ pkgs }:
let
  lib = pkgs.lib;

  # `go.mod` asks for 1.27 and `github.com/egoist/mygo` for 1.27.3, so a floating `pkgs.go` would
  # be a build that fails on somebody else's machine first.
  go = pkgs.go_1_27;

  webview = import ./webview.nix { inherit pkgs; };
in
pkgs.mkShell {
  packages = [
    go
    pkgs.nodejs
    pkgs.pnpm
    pkgs.bun
    pkgs.git
    pkgs.gh
  ]
  ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux webview;

  LD_LIBRARY_PATH = lib.optionalString pkgs.stdenv.hostPlatform.isLinux (lib.makeLibraryPath webview);

  # Without this Go silently downloads the toolchain `go.mod` names, which shadows the one the
  # shell provides and needs the network to do it.
  GOTOOLCHAIN = "local";
}

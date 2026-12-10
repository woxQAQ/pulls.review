# The Go backend of the desktop app (`packages/desktop`): the part that runs `git`, keeps the
# project registry, holds credentials and speaks ACP. It is pure Go - the webview is reached
# through `purego`, not linked - so `CGO_ENABLED=0` holds on every platform.
#
# This is not the shipped app: the window, the page bundle and the installers come from
# `mygo build`, which needs the npm CLI and is run through `pnpm desktop:build`.
{ pkgs }:
let
  lib = pkgs.lib;

  # `mygo.config.ts` owns the version; read it here so a release cannot drift from the binary.
  version = lib.pipe (lib.splitString "\n" (builtins.readFile ../packages/desktop/mygo.config.ts)) [
    (lib.findFirst (lib.hasInfix "version:") (throw "mygo.config.ts no longer declares a version"))
    (lib.match " *version: '([^']+)',? *")
    builtins.head
  ];
in
pkgs.buildGoModule {
  pname = "pulls-review-server";
  inherit version;

  # Only the module: `packages/desktop/build` holds the installers of a previous `mygo build`, and
  # copying them into the store would make every artifact a new input.
  src = lib.fileset.toSource {
    root = ../packages/desktop;
    fileset = lib.fileset.unions [
      ../packages/desktop/go.mod
      ../packages/desktop/go.sum
      ../packages/desktop/main.go
      ../packages/desktop/internal
    ];
  };

  vendorHash = "sha256-xThyVPKEej2g5Rz+7V+Xqw8UGgjiDEy+86ZtNNyycS4=";
  subPackages = [ "." ];

  env.CGO_ENABLED = "0";

  # `go build` names the binary after the module's last element; the app is `pulls-review`.
  postInstall = ''
    mv $out/bin/desktop $out/bin/pulls-review
  '';
  ldflags = [
    "-s"
    "-w"
  ];

  # The window opens here, so the webview has to be findable from here too; see `nix/webview.nix`.
  nativeBuildInputs = lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.makeWrapper;
  postFixup = lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
    wrapProgram $out/bin/pulls-review \
      --prefix LD_LIBRARY_PATH : ${lib.makeLibraryPath (import ./webview.nix { inherit pkgs; })}
  '';

  meta = {
    description = "The Go backend of the pulls.review desktop app";
    homepage = "https://pulls.review";
    license = lib.licenses.mit;
    mainProgram = "pulls-review";
  };
}

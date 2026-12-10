# The Linux webview.
#
# Go reaches GTK 4 and WebKitGTK 6.0 with `dlopen`, not the linker, so these are not build inputs:
# they are libraries the loader has to find at run time, which means `LD_LIBRARY_PATH`. Both the
# dev shell (`mygo dev`) and the packaged binary (`nix/desktop.nix`) ask for the same list, and
# `mygo doctor` reports which of the two is missing.
{ pkgs }:
with pkgs;
[
  webkitgtk_6_0
  gtk4
  libsoup_3
  glib
  gdk-pixbuf
  graphene
  pango
  cairo
  harfbuzz
]

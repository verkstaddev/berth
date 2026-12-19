# North Star theme (example plugin)

This folder is a complete Berth theme plugin. The manifest type is `theme`, and
`theme.colors` maps CSS custom property names (without the leading `--`) to
colors. After installing, pick **North Star** in the theme selector in the top
bar.

Install from the repository root:

```bash
berth plugins install examples/plugins/north-star-theme
```

Or copy this folder by hand into `$BERTH_HOME/plugins/north-star-theme`. Berth
reads `<plugins folder>/<folder>/manifest.json` on every request, so a refresh
is enough to pick up changes. Invalid manifests are reported by
`berth plugins list` and never crash the server.

Color values are limited to hex, `rgb()`, `rgba()`, `hsl()`, `hsla()` and plain
color names. Unknown keys are ignored by the web UI.

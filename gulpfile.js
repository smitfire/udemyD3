const { src, dest, watch, series, parallel } = require('gulp');
const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const path = require('path');
const { Transform } = require('stream');
const babel = require('@babel/core');
const sass = require('sass');
const postcss = require('postcss');
const autoprefixer = require('autoprefixer');
const cssnano = require('cssnano');
const terser = require('terser');
const htmlMinifier = require('html-minifier-terser');

const port = Number(process.env.PORT) || 9000;
const isProd = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';
const isDev = !isProd && !isTest;

function transformFile(fn) {
  return new Transform({
    objectMode: true,
    transform(file, _enc, cb) {
      if (file.isNull()) {
        cb(null, file);
        return;
      }
      Promise.resolve(fn(file)).then(
        (result) => cb(null, result),
        (err) => cb(err),
      );
    },
  });
}

function styles() {
  return src('app/styles/*.scss', { sourcemaps: !isProd })
    .pipe(
      transformFile(async (file) => {
        const compiled = sass.compile(file.path, {
          style: 'expanded',
          loadPaths: ['.'],
        });
        const plugins = [autoprefixer(), ...(isProd ? [cssnano()] : [])];
        const processed = await postcss(plugins).process(compiled.css, {
          from: file.path,
          to: file.path.replace(/\.scss$/, '.css'),
        });
        file.contents = Buffer.from(processed.css);
        file.extname = '.css';
        return file;
      }),
    )
    .pipe(dest('.tmp/styles', { sourcemaps: !isProd }));
}

function scripts() {
  return src('app/scripts/**/*.js', { sourcemaps: !isProd })
    .pipe(
      transformFile(async (file) => {
        const result = await babel.transformAsync(file.contents.toString('utf8'), {
          filename: file.path,
          sourceMaps: !isProd,
        });
        file.contents = Buffer.from(result.code);
        return file;
      }),
    )
    .pipe(dest('.tmp/scripts', { sourcemaps: !isProd ? '.' : false }));
}

async function modernizr() {
  const configPath = path.join(__dirname, 'modernizr.json');
  const config = JSON.parse(await fsp.readFile(configPath, 'utf8'));
  const prefix = typeof config.classPrefix === 'string' ? config.classPrefix : '';
  const features = Array.isArray(config['feature-detects']) ? config['feature-detects'] : [];

  const featureMap = {
    'css/supports': "typeof window.CSS !== 'undefined' && typeof window.CSS.supports === 'function'",
    'img/sizes': "'sizes' in document.createElement('img')",
    'img/srcset': "'srcset' in document.createElement('img')",
    serviceworker: "'serviceWorker' in navigator",
    touchevents: "'ontouchstart' in window || (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)",
  };

  const checks = features
    .map((f) => {
      const key = f.split('/').pop();
      const expr = featureMap[f] || 'true';
      return `Modernizr[${JSON.stringify(key)}] = Boolean(${expr});`;
    })
    .join('\n  ');

  const script = `(function (window, document) {
  var Modernizr = window.Modernizr || {};
  ${checks}
  var docEl = document.documentElement;
  if (docEl) {
    docEl.className = docEl.className.replace(/\\bno-js\\b/, 'js');
    var prefix = ${JSON.stringify(prefix)};
    Object.keys(Modernizr).forEach(function (key) {
      if (typeof Modernizr[key] === 'boolean') {
        docEl.classList.add(prefix + (Modernizr[key] ? '' : 'no-') + key);
      }
    });
  }
  window.Modernizr = Modernizr;
})(window, document);
`;

  const outDir = path.join(__dirname, '.tmp', 'scripts');
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.writeFile(path.join(outDir, 'modernizr.js'), script, 'utf8');
}

async function readAsset(relPath, searchPaths) {
  const cleaned = relPath.replace(/^\/+/, '');
  for (const base of searchPaths) {
    const candidate = path.join(__dirname, base, cleaned);
    if (fs.existsSync(candidate)) {
      return fsp.readFile(candidate, 'utf8');
    }
  }
  throw new Error(`Asset not found for build block: ${relPath}`);
}

function html() {
  const searchPaths = ['.tmp', 'app', '.'];
  return src('app/*.html').pipe(
    transformFile(async (file) => {
      let source = file.contents.toString('utf8');
      const blockRegex = /<!--\s*build:(css|js)\s+([^\s]+)\s*-->([\s\S]*?)<!--\s*endbuild\s*-->/g;
      const replacements = [];

      let match;
      while ((match = blockRegex.exec(source)) !== null) {
        const [fullMatch, kind, targetPath, inner] = match;
        const assetRegex = kind === 'css' ? /href=["']([^"']+)["']/g : /src=["']([^"']+)["']/g;
        const assets = [];
        let assetMatch;
        while ((assetMatch = assetRegex.exec(inner)) !== null) {
          assets.push(assetMatch[1]);
        }

        if (assets.length === 0) {
          replacements.push({ fullMatch, tag: '' });
          continue;
        }

        const contents = await Promise.all(assets.map((asset) => readAsset(asset, searchPaths)));
        let bundled = contents.join('\n');

        if (kind === 'css') {
          const processed = await postcss([cssnano()]).process(bundled, {
            from: undefined,
            to: targetPath,
          });
          bundled = processed.css;
        } else {
          const minified = await terser.minify(bundled);
          bundled = minified.code ?? bundled;
        }

        const outFile = path.join(__dirname, 'dist', targetPath);
        await fsp.mkdir(path.dirname(outFile), { recursive: true });
        await fsp.writeFile(outFile, bundled, 'utf8');

        const tag =
          kind === 'css'
            ? `<link rel="stylesheet" href="${targetPath}">`
            : `<script src="${targetPath}"></script>`;
        replacements.push({ fullMatch, tag });
      }

      for (const { fullMatch, tag } of replacements) {
        source = source.replace(fullMatch, tag);
      }

      const minifiedHtml = await htmlMinifier.minify(source, {
        collapseWhitespace: true,
        minifyCSS: true,
        minifyJS: true,
        processConditionalComments: true,
        removeComments: true,
        removeEmptyAttributes: true,
        removeScriptTypeAttributes: true,
        removeStyleLinkTypeAttributes: true,
      });

      file.contents = Buffer.from(minifiedHtml);
      return file;
    }),
  ).pipe(dest('dist'));
}

function images() {
  if (!fs.existsSync(path.join(__dirname, 'app', 'images'))) {
    return Promise.resolve();
  }
  return src('app/images/**/*', { allowEmpty: true, encoding: false }).pipe(dest('dist/images'));
}

function fonts() {
  if (!fs.existsSync(path.join(__dirname, 'app', 'fonts'))) {
    return Promise.resolve();
  }
  return src('app/fonts/**/*.{eot,svg,ttf,woff,woff2}', { allowEmpty: true, encoding: false }).pipe(
    dest(isProd ? 'dist/fonts' : '.tmp/fonts'),
  );
}

function extras() {
  return src(['app/*', '!app/*.html'], { dot: true, allowEmpty: true, encoding: false, nodir: true }).pipe(
    dest('dist'),
  );
}

async function clean() {
  await Promise.all([
    fsp.rm(path.join(__dirname, '.tmp'), { recursive: true, force: true }),
    fsp.rm(path.join(__dirname, 'dist'), { recursive: true, force: true }),
  ]);
}

const build = series(
  clean,
  parallel(series(parallel(styles, scripts, modernizr), html), images, fonts, extras),
);

function startStaticServer(baseDirs, routes = {}) {
  const mimeTypes = {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.ico': 'image/x-icon',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.txt': 'text/plain; charset=utf-8',
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://localhost:${port}`);
    let relPath = decodeURIComponent(reqUrl.pathname);
    if (relPath === '/') relPath = '/index.html';

    const candidates = [];
    for (const [mount, target] of Object.entries(routes)) {
      if (relPath.startsWith(mount)) {
        candidates.push(path.join(__dirname, target, relPath.slice(mount.length)));
      }
    }
    for (const base of baseDirs) {
      candidates.push(path.join(__dirname, base, relPath));
    }

    for (const filePath of candidates) {
      try {
        const stat = await fsp.stat(filePath);
        if (stat.isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
          fs.createReadStream(filePath).pipe(res);
          return;
        }
      } catch {
        // try next search root
      }
    }

    res.writeHead(404);
    res.end('Not found');
  });

  server.listen(port);
}

function startAppServer() {
  startStaticServer(['.tmp', 'app'], { '/node_modules': 'node_modules' });
  watch('app/styles/**/*.scss', styles);
  watch('app/scripts/**/*.js', scripts);
  watch('modernizr.json', modernizr);
  watch('app/fonts/**/*', fonts);
}

function startTestServer() {
  startStaticServer(['test'], { '/scripts': '.tmp/scripts', '/node_modules': 'node_modules' });
  watch('app/scripts/**/*.js', scripts);
}

function startDistServer() {
  startStaticServer(['dist'], { '/node_modules': 'node_modules' });
}

let serve;
if (isDev) {
  serve = series(clean, parallel(styles, scripts, modernizr, fonts), startAppServer);
} else if (isTest) {
  serve = series(clean, scripts, startTestServer);
} else if (isProd) {
  serve = series(build, startDistServer);
}

exports.serve = serve;
exports.build = build;
exports.default = build;

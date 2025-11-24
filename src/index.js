#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const chalk = require('chalk');
const semver = require('semver');
const npmFetch = require('npm-registry-fetch');
const { Command } = require('commander');

async function readPackageJson(cwd) {
  const packagePath = path.join(cwd, 'package.json');
  const content = await fs.promises.readFile(packagePath, 'utf8').catch(() => null);
  if (!content) {
    throw new Error(`package.json not found at ${packagePath}`);
  }
  const parsed = JSON.parse(content);
  return parsed;
}

function collectDependencies(pkg, includeDev) {
  const prod = pkg.dependencies || {};
  const dev = includeDev ? pkg.devDependencies || {} : {};
  return { ...prod, ...dev };
}

async function fetchPackageMetadata(name) {
  try {
    const meta = await npmFetch.json(`/${encodeURIComponent(name)}`);
    return meta;
  } catch (err) {
    return { error: err.message };
  }
}

function summarizePackage(name, range, meta) {
  if (meta && meta.error) {
    return {
      name,
      current: range,
      error: meta.error,
    };
  }

  const latest = meta?.['dist-tags']?.latest;
  const latestInfo = latest ? meta.versions?.[latest] : undefined;
  const deprecated = latestInfo?.deprecated || false;
  const license = latestInfo?.license || meta.license || 'unknown';
  const time = meta.time || {};
  const latestDate = latest && time[latest];

  const minInstalled = semver.minVersion(range);
  const installedSemver = minInstalled ? minInstalled.version : null;

  const outdated = latest && installedSemver ? semver.lt(installedSemver, latest) : false;
  const satisfiesLatest = latest ? semver.satisfies(latest, range, { includePrerelease: true }) : false;

  return {
    name,
    current: range,
    installedSemver,
    latest,
    latestDate,
    deprecated,
    license,
    outdated,
    satisfiesLatest,
  };
}

async function runNpmAudit(cwd) {
  return new Promise((resolve) => {
    const child = spawn('npm', ['audit', '--json'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errOut = '';
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      errOut += chunk.toString();
    });
    child.on('close', (code) => {
      if (code !== 0 && !output) {
        resolve({ error: errOut.trim() || `npm audit exited with code ${code}` });
        return;
      }
      try {
        const parsed = JSON.parse(output);
        resolve(parsed);
      } catch (err) {
        resolve({ error: err.message || 'Failed to parse npm audit output' });
      }
    });
  });
}

function formatReport(results, auditData, format) {
  if (format === 'json') {
    return JSON.stringify({ dependencies: results, audit: auditData }, null, 2);
  }

  const lines = [];
  lines.push(chalk.bold('Dependency Health Report'));
  results.forEach((dep) => {
    const status = dep.error
      ? chalk.red('error')
      : dep.deprecated
        ? chalk.red('deprecated')
        : dep.outdated
          ? chalk.yellow('outdated')
          : chalk.green('ok');

    lines.push(`${status} ${chalk.cyan(dep.name)} ${chalk.gray(dep.current)}`);
    if (dep.error) {
      lines.push(`  ${chalk.red(dep.error)}`);
      return;
    }
    if (dep.installedSemver && dep.latest) {
      lines.push(`  installed: ${dep.installedSemver} latest: ${dep.latest}${dep.latestDate ? ` (${dep.latestDate})` : ''}`);
    } else if (dep.latest) {
      lines.push(`  latest: ${dep.latest}${dep.latestDate ? ` (${dep.latestDate})` : ''}`);
    }
    lines.push(`  license: ${dep.license}`);
    if (!dep.satisfiesLatest && dep.latest) {
      lines.push(`  ${chalk.yellow('latest not within requested range, consider updating')}`);
    }
  });

  if (auditData) {
    if (auditData.error) {
      lines.push('');
      lines.push(chalk.red(`npm audit failed: ${auditData.error}`));
    } else if (auditData.metadata) {
      const { vulnerabilities, totalDependencies } = auditData.metadata;
      lines.push('');
      lines.push(chalk.bold('Security summary'));
      lines.push(`  dependencies scanned: ${totalDependencies}`);
      Object.entries(vulnerabilities || {}).forEach(([level, count]) => {
        if (count > 0) {
          const color = level === 'critical' || level === 'high' ? chalk.red : chalk.yellow;
          lines.push(`  ${color(level)}: ${count}`);
        }
      });
      if (!Object.values(vulnerabilities || {}).some((c) => c > 0)) {
        lines.push(`  ${chalk.green('no known vulnerabilities reported')}`);
      }
    }
  }

  return lines.join('\n');
}

async function runHealthCheck(options = {}) {
  const cwd = options.cwd || process.cwd();
  const pkg = await readPackageJson(cwd);
  const deps = collectDependencies(pkg, options.includeDev);
  const entries = Object.entries(deps);

  if (!entries.length) {
    return { dependencies: [], audit: null };
  }

  const reports = [];
  for (const [name, range] of entries) {
    const meta = await fetchPackageMetadata(name);
    reports.push(summarizePackage(name, range, meta));
  }

  let auditResult = null;
  if (options.runAudit) {
    auditResult = await runNpmAudit(cwd);
  }

  return { dependencies: reports, audit: auditResult };
}

async function cli(argv) {
  const program = new Command();
  program
    .name('dep-health')
    .description('Inspect npm dependencies for updates, deprecations, and vulnerabilities.')
    .option('-p, --path <path>', 'path to project with package.json', process.cwd())
    .option('-d, --include-dev', 'include devDependencies', false)
    .option('-a, --audit', 'run npm audit (requires npm and registry access)', false)
    .option('-f, --format <format>', 'output format (text|json)', 'text');

  program.parse(argv);
  const opts = program.opts();

  try {
    const { dependencies, audit } = await runHealthCheck({
      cwd: path.resolve(opts.path),
      includeDev: opts.includeDev,
      runAudit: opts.audit,
    });
    const output = formatReport(dependencies, audit, opts.format);
    console.log(output);
  } catch (err) {
    console.error(chalk.red(err.message));
    process.exit(1);
  }
}

module.exports = {
  runHealthCheck,
  formatReport,
  cli,
};

if (require.main === module) {
  cli(process.argv);
}

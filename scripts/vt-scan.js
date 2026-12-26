#!/usr/bin/env node

/**
 * VirusTotal URL Scanner for MAX Video Downloader CoApp
 * Moves VT logic out of bash into Node for better resilience and maintainability.
 */

const fs = require('fs');
const path = require('path');
const { releaseFiles, statusLine } = require('./verify');

// Configuration & Constants
const VT_BASE_URL = 'https://www.virustotal.com/api/v3';
const MAX_RETRIES = 3;
const RETRY_DELAY = 2000;

// CLI Args parsing
const args = process.argv.slice(2);
function getArgValue(flag) {
	const index = args.findIndex(a => a === flag || a.startsWith(`${flag}=`));
	if (index === -1) return null;
	const arg = args[index];
	if (arg.includes('=')) return arg.split('=')[1];
	const next = args[index + 1];
	return (next && !next.startsWith('--')) ? next : null;
}

const distPathArg = getArgValue('--dist');
const apiKey = process.env.VT_API_KEY || getArgValue('--api-key');

if (!distPathArg) {
	console.error('[ERROR] Missing required --dist argument');
	process.exit(1);
}

if (!apiKey) {
	console.error('[ERROR] Missing VirusTotal API key (pass via VT_API_KEY env or --api-key flag)');
	process.exit(1);
}

const DIST_DIR = path.resolve(distPathArg);

// utility to wait for X ms
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// utility to compute VT URL ID (base64url without padding)
function computeUrlId(url) {
	return Buffer.from(url)
		.toString('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');
}

/**
 * Enhanced Fetch with Retries and proper Header merging
 */
async function vtFetch(endpoint, options = {}) {
	const url = endpoint.startsWith('http') ? endpoint : `${VT_BASE_URL}${endpoint}`;
  
	// Build merged headers to avoid spreading issues
	const mergedHeaders = { 
		'x-apikey': apiKey, 
		'accept': 'application/json',
		...(options.headers || {}) 
	};

	const finalOptions = { 
		...options, 
		headers: mergedHeaders 
	};

	let lastError;
	for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
		try {
			const response = await fetch(url, finalOptions);
      
			if (response.status === 429) {
				const retryAfter = response.headers.get('retry-after');
				const delay = retryAfter ? parseInt(retryAfter) * 1000 : RETRY_DELAY * (attempt + 1);
				console.warn(`[WARN] Rate limited (429). Retrying in ${delay}ms...`);
				await sleep(delay);
				continue;
			}

			if (response.status === 401 || response.status === 403) {
				console.error(`[ERROR] VT Auth/Permission error: ${response.status} ${response.statusText}`);
				process.exit(2);
			}

			return response;
		} catch (err) {
			lastError = err;
			await sleep(RETRY_DELAY * (attempt + 1));
		}
	}

	throw lastError || new Error(`Failed to fetch ${url} after ${MAX_RETRIES} attempts`);
}

/**
 * Triggers a fresh analysis with robust fallback
 */
async function triggerAnalysis(downloadUrl, urlId) {
	// 1. Try re-analyze existing object first
	try {
		const reanalyzeResp = await vtFetch(`/urls/${urlId}/analyse`, { method: 'POST' });
		if (reanalyzeResp.ok) {
			const data = await reanalyzeResp.json();
			if (data.data?.id) return true;
		}
	} catch (err) {
		// Silently continue to fallback on throw
	}

	// 2. Fallback to POST /urls (Scan URL)
	try {
		const params = new URLSearchParams();
		params.append('url', downloadUrl);
		const scanResp = await vtFetch('/urls', {
			method: 'POST',
			body: params,
			headers: { 'content-type': 'application/x-www-form-urlencoded' }
		});
		if (scanResp.ok) {
			const data = await scanResp.json();
			if (data.data?.id) return true;
		} else {
			const errBody = await scanResp.text();
			console.warn(`  [WARN] Fallback scan failed: ${scanResp.status} ${errBody.slice(0, 100)}`);
		}
	} catch (err) {
		console.warn(`  [WARN] Analysis trigger fallback error: ${err.message}`);
	}

	return false;
}

/**
 * Main logic for a single artifact
 */
async function processArtifact(filename, repo) {
	const downloadUrl = `https://github.com/${repo}/releases/latest/download/${filename}`;
	const urlId = computeUrlId(downloadUrl);
	const reportUrl = `https://www.virustotal.com/gui/url/${urlId}`;

	if (!await triggerAnalysis(downloadUrl, urlId)) {
		statusLine(process.stderr, 33, `  [WARN] ${filename} · Could not request a URL rescan`);
	}

	// This endpoint returns the last saved report while the requested rescan runs.
	try {
		const reportResp = await vtFetch(`/urls/${urlId}`);
		if (!reportResp.ok) throw new Error(`HTTP ${reportResp.status}`);
		const data = await reportResp.json();
		const attr = data.data?.attributes;
		const { malicious, suspicious } = attr?.last_analysis_stats || {};
		if (malicious > 0 || suspicious > 0) {
			const verdict = malicious > 0 ? 'malicious' : 'suspicious';
			const lastDate = attr.last_analysis_date ? new Date(attr.last_analysis_date * 1000).toISOString() : 'unknown date';
			statusLine(process.stdout, malicious > 0 ? 31 : 33, `  [${verdict.toUpperCase()}] ${filename} · ${malicious ?? '?'} malicious, ${suspicious ?? '?'} suspicious · Last report ${lastDate}`);
			console.log(`    ${reportUrl}`);
			return verdict;
		}
		if (malicious === 0 && suspicious === 0 && attr.last_analysis_date) return 'unflagged';

		statusLine(process.stdout, 33, `  [NO VERDICT] ${filename} · No completed URL report available`);
		console.log(`    ${reportUrl}`);
		return 'unavailable';
	} catch (err) {
		statusLine(process.stderr, 31, `  [REPORT FAILED] ${filename} · ${err.message}`);
		return 'failed';
	}
}

async function main() {
	if (!fs.existsSync(DIST_DIR)) {
		console.error(`[ERROR] Dist directory not found: ${DIST_DIR}`);
		process.exit(1);
	}

	const repo = process.env.RELEASE_REPO || 'suwot/mvd-coapp';
	const files = releaseFiles.filter(file => file !== 'install.sh' && fs.existsSync(path.join(DIST_DIR, file)));

	if (files.length === 0) {
		console.warn('[WARN] No artifacts found in dist/ to scan.');
		process.exit(0);
	}

	console.log(`VirusTotal · Requesting URL rescans for ${files.length} assets and checking the last saved reports`);
	const counts = { unflagged: 0, malicious: 0, suspicious: 0, unavailable: 0, failed: 0 };

	for (const [index, file] of files.entries()) {
		statusLine(process.stdout, 36, `  [${index + 1}/${files.length}] Checking ${file}`);
		counts[await processArtifact(file, repo)]++;
	}

	console.log(`VirusTotal · ${counts.unflagged} unflagged, ${counts.malicious} malicious, ${counts.suspicious} suspicious, ${counts.unavailable} without verdict, ${counts.failed} failed`);
	if (counts.failed === files.length) process.exitCode = 3;
}

main().catch(err => {
	console.error('[FATAL] Unexpected error:', err);
	process.exit(3);
});

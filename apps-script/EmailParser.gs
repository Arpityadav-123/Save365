/**
 * Save365 — Untrusted Email Sanitizer & Deterministic Fallback Parser
 *
 * Responsibilities:
 * 1. Strip quoted email history (Gmail, Outlook, Apple Mail, `>` lines, signatures).
 * 2. Sanitize untrusted input (remove control chars, cap length, neutralize HTML).
 * 3. Deterministically classify English, Hindi, and Hinglish replies when NVIDIA AI
 *    is unavailable, unconfigured, or returns invalid output.
 * 4. Strictly refuse to record deposits for:
 *      - Future commitments ("I will save 50 tomorrow", "kal save karunga")
 *      - Questions ("Should I save 50?", "How much have I saved?")
 *      - Negative statements ("Didn't save today", "aaj nahi kiya", "not saved 20")
 *      - Ambiguous replies ("ok", "thanks", "maybe 20 or 30")
 *      - Out-of-range or non-integer amounts (0, -5, 500, 12.5)
 */
var Save365EmailParser = (function () {
  var MAX_CHARS = 1500;

  var DEVANAGARI_DIGITS = {
    '०': '0', '१': '1', '२': '2', '३': '3', '४': '4',
    '५': '5', '६': '6', '७': '7', '८': '8', '९': '9'
  };

  function normalizeDigits(text) {
    return String(text || '').replace(/[०-९]/g, function (d) {
      return DEVANAGARI_DIGITS[d] || d;
    });
  }

  function sanitizeUntrustedText(raw, maxChars) {
    var limit = maxChars || MAX_CHARS;
    var s = String(raw || '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
      .trim();
    if (s.length > limit) {
      s = s.slice(0, limit);
    }
    return s;
  }

  /**
   * Strip quoted previous thread messages and email signatures.
   */
  function stripQuotedReply(rawBody) {
    var text = sanitizeUntrustedText(rawBody, 8000);
    if (!text) return '';

    var lines = text.split('\n');
    var kept = [];

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var trimmed = line.trim();

      // Gmail / Apple Mail quote headers (EN + Hindi)
      if (/^On\s+.+\s+wrote:\s*$/i.test(trimmed)) break;
      if (/^On\s+\w{3},?\s+\d{1,2}\s+\w+/i.test(trimmed) && i + 1 < lines.length && /wrote:\s*$/i.test(lines[i + 1].trim())) break;
      if (/^.+ने लिखा:\s*$/.test(trimmed)) break;

      // Outlook / forwarded separators
      if (/^-{2,}\s*(Original Message|Forwarded message)\s*-{2,}$/i.test(trimmed)) break;
      if (/^_{5,}$/.test(trimmed)) break;
      if (/^From:\s+.+@.+$/i.test(trimmed) && i > 0) break;

      // Standard RFC 3676 signature delimiter
      if (trimmed === '--' || line === '-- ') break;

      // Common mobile signatures
      if (/^Sent from my (iPhone|iPad|Android|Samsung|OnePlus|Pixel)/i.test(trimmed)) break;
      if (/^Get Outlook for (iOS|Android)/i.test(trimmed)) break;

      // Skip quoted '>' lines
      if (/^>+/.test(trimmed)) continue;

      kept.push(line);
    }

    return sanitizeUntrustedText(
      kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
      MAX_CHARS
    );
  }

  /**
   * Extract normalized single email address from a Gmail `From` header.
   * Rejects multiple addresses, unquoted commas, or malformed angle-brackets.
   */
  function extractSenderEmail(fromHeader) {
    var s = String(fromHeader || '').trim();
    if (!s || /[\r\n]/.test(s)) return '';
    // Strip quoted display-name text before checking for multi-address commas
    var unquoted = s.replace(/"(?:\\.|[^"\\])*"/g, '');
    if (unquoted.indexOf(',') !== -1) return '';
    var allAngles = unquoted.match(/<[^<>]*>/g) || [];
    if (allAngles.length > 1) return '';
    var candidate = allAngles.length === 1 ? allAngles[0].slice(1, -1).trim() : unquoted.trim();
    candidate = candidate.toLowerCase();
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(candidate)) {
      return '';
    }
    return candidate;
  }

  function extractEmailDomain(email) {
    var parts = String(email || '').toLowerCase().trim().split('@');
    return parts.length === 2 ? parts[1] : '';
  }

  function extractDomainToken(rawToken) {
    var cleaned = String(rawToken || '').toLowerCase().trim().replace(/^["'<]+|["'>;,)]+$/g, '');
    if (cleaned.indexOf('@') !== -1) {
      cleaned = extractEmailDomain(cleaned);
    }
    return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(cleaned) ? cleaned : '';
  }

  /**
   * Strict domain alignment: exact match, or candidate is a valid subdomain of expectedDomain.
   * Never allows a shorter parent domain (like `com` or `co.uk`) to match expectedDomain.
   */
  function domainsAlign(candidateDomain, expectedDomain) {
    var c = extractDomainToken(candidateDomain);
    var e = extractDomainToken(expectedDomain);
    if (!c || !e) return false;
    return c === e || c.endsWith('.' + e);
  }

  // Hard provenance invariant (NOT toggleable by config):
  // Matching literal "mx.google.com" in GmailMessage.getHeader('Authentication-Results')
  // does NOT prove Gmail generated that header or stripped attacker-supplied duplicates.
  // Until a documented trusted provenance channel is implemented and reviewed, ALL replies
  // must fail closed to authenticated website confirmation — never auto-mutate deposits.
  var TRUSTED_HEADER_PROVENANCE_VERIFIED = false;

  /**
   * Strict fail-closed aligned Gmail authentication verifier.
   * From/subject/thread AND literal `mx.google.com` header strings are NEVER sufficient
   * to auto-record deposits without documented header provenance guarantees.
   *
   * Returns { alignedPass: boolean, authStatus: 'aligned_pass'|'unverified'|'failed', reason: string }.
   */
  function verifyAlignedGmailAuthentication(fromHeader, authResultsHeader, expectedSenderEmail) {
    var senderEmail = extractSenderEmail(fromHeader);
    var expected = String(expectedSenderEmail || '').trim().toLowerCase();
    if (!senderEmail || !expected || senderEmail !== expected) {
      return { alignedPass: false, authStatus: 'failed', reason: 'unauthorized_sender' };
    }

    // Refuse array/multi-header ambiguity unless caller passes Gmail's single trusted receiving header
    if (typeof authResultsHeader !== 'string') {
      return { alignedPass: false, authStatus: 'unverified', reason: 'auth_header_missing' };
    }
    var h = authResultsHeader.replace(/\r?\n[ \t]+/g, ' ').toLowerCase().trim();
    if (!h) {
      return { alignedPass: false, authStatus: 'unverified', reason: 'auth_header_missing' };
    }
    // Reject multiple concatenated Authentication-Results lines
    if (/[\r\n]/.test(h)) {
      return { alignedPass: false, authStatus: 'unverified', reason: 'multiple_auth_headers_untrusted' };
    }

    // Require exact Google MX reporting host (reject spoofed relays or arbitrary *.google.com hosts)
    var authHostMatch = h.match(/^\s*([a-z0-9.-]+)\s*;/);
    var authHost = authHostMatch ? authHostMatch[1] : '';
    if (authHost !== 'mx.google.com') {
      return { alignedPass: false, authStatus: 'unverified', reason: 'untrusted_authserv_id' };
    }

    // Any explicit failure rejects outright (hard reject)
    if (/(?:^|[\s;])(spf|dkim|dmarc)=(fail|softfail|permerror)\b/.test(h)) {
      return { alignedPass: false, authStatus: 'failed', reason: 'auth_verdict_failed' };
    }
    // Any temperror/neutral/policy error fails closed to unverified (never auto-record)
    if (/(?:^|[\s;])(spf|dkim|dmarc)=(temperror|neutral|none|bestguesspass)\b/.test(h)) {
      return { alignedPass: false, authStatus: 'unverified', reason: 'auth_verdict_inconclusive' };
    }

    var senderDomain = extractEmailDomain(senderEmail);
    var clauses = h.split(';').slice(1); // skip authserv-id

    var dmarcAlignedPass = false;
    var dkimAlignedPass = false;
    var spfAlignedPass = false;

    for (var i = 0; i < clauses.length; i++) {
      var clause = clauses[i].trim();
      if (!clause) continue;

      if (/^dmarc=pass\b/.test(clause)) {
        var dmarcFromMatch = clause.match(/\bheader\.from=([^\s;()]+)/);
        if (dmarcFromMatch && domainsAlign(dmarcFromMatch[1], senderDomain)) {
          dmarcAlignedPass = true;
        }
      } else if (/^dkim=pass\b/.test(clause)) {
        var dkimDomainMatch = clause.match(/\bheader\.d=([^\s;()]+)/);
        if (dkimDomainMatch && domainsAlign(dkimDomainMatch[1], senderDomain)) {
          dkimAlignedPass = true;
        }
      } else if (/^spf=pass\b/.test(clause)) {
        var spfFromMatch = clause.match(/\bsmtp\.mailfrom=([^\s;()]+)/);
        if (spfFromMatch && domainsAlign(spfFromMatch[1], senderDomain)) {
          spfAlignedPass = true;
        }
      }
    }

    if (dmarcAlignedPass || (dkimAlignedPass && spfAlignedPass)) {
      if (!TRUSTED_HEADER_PROVENANCE_VERIFIED) {
        return {
          alignedPass: false,
          authStatus: 'unverified',
          reason: 'unverified_header_provenance'
        };
      }
      return {
        alignedPass: true,
        authStatus: 'aligned_pass',
        reason: dmarcAlignedPass ? 'dmarc_aligned_pass' : 'dkim_spf_aligned_pass'
      };
    }

    return { alignedPass: false, authStatus: 'unverified', reason: 'alignment_not_established' };
  }

  function extractMessageIdTokens(headerValue) {
    var s = String(headerValue || '').toLowerCase();
    var matches = s.match(/<[^<>\s]+@[^<>\s]+>/g) || [];
    var tokens = [];
    for (var i = 0; i < matches.length; i++) {
      tokens.push(matches[i]);
    }
    return tokens;
  }

  var REPLY_TOKEN_REGEX = /\b(S365-(?:[0-9A-F]{8}-){3}[0-9A-F]{8})\b/i;

  function toHexBytes(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
      out += ('0' + b.toString(16)).slice(-2);
    }
    return out;
  }

  /**
   * Generate a 128-bit cryptographic per-reminder reply token (S365-XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX).
   */
  function generateReplyToken(customRandomHexFn) {
    var hex = '';
    if (typeof customRandomHexFn === 'function') {
      hex = String(customRandomHexFn()).replace(/[^0-9a-f]/gi, '').toUpperCase();
    } else if (typeof Utilities !== 'undefined' && typeof Utilities.getUuid === 'function') {
      // Combine two SecureRandom-backed UUIDv4s, then take 32 hex chars (128 bits)
      hex = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').toUpperCase();
    } else if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      var arr = new Uint8Array(16);
      crypto.getRandomValues(arr);
      hex = toHexBytes(arr).toUpperCase();
    } else {
      throw new Error('No cryptographically secure random generator available for reply token.');
    }
    if (hex.length < 32) {
      throw new Error('Insufficient entropy returned for reply token.');
    }
    hex = hex.slice(0, 32);
    return 'S365-' + hex.slice(0, 8) + '-' + hex.slice(8, 16) + '-' + hex.slice(16, 24) + '-' + hex.slice(24, 32);
  }

  /**
   * Compute lowercase 64-char SHA-256 hex digest.
   * Uses Apps Script Utilities.computeDigest by default, or caller-injected hash function in Node tests.
   */
  function sha256Hex(value, customSha256Fn) {
    var str = String(value || '');
    if (typeof customSha256Fn === 'function') {
      return String(customSha256Fn(str)).toLowerCase();
    }
    if (typeof Utilities !== 'undefined' && typeof Utilities.computeDigest === 'function') {
      var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str, Utilities.Charset.UTF_8);
      return toHexBytes(raw).toLowerCase();
    }
    throw new Error('No SHA-256 implementation available.');
  }

  /**
   * Constant-time string equality check for comparing SHA-256 hex digests.
   */
  function constantTimeEquals(a, b) {
    var sa = String(a || '');
    var sb = String(b || '');
    if (sa.length !== sb.length || sa.length === 0) return false;
    var diff = 0;
    for (var i = 0; i < sa.length; i++) {
      diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
    }
    return diff === 0;
  }

  /**
   * Extract Reply Ref token from the FULL raw email body (including quoted reminder).
   * Returns normalized uppercase token or empty string.
   */
  function extractReplyToken(rawBody) {
    var m = String(rawBody || '').match(REPLY_TOKEN_REGEX);
    return m ? m[1].toUpperCase() : '';
  }

  /**
   * Verify a reply's per-reminder secret token against the stored SHA-256 hash and expiry.
   */
  function verifyReplyToken(rawBody, threadRecord, customSha256Fn, nowMs) {
    if (!threadRecord || !threadRecord.reply_token_hash) {
      return { verified: false, reason: 'missing_stored_reply_token' };
    }
    var storedHash = String(threadRecord.reply_token_hash).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(storedHash)) {
      return { verified: false, reason: 'invalid_stored_reply_token' };
    }
    var expiresAt = threadRecord.reply_token_expires_at ? Date.parse(threadRecord.reply_token_expires_at) : NaN;
    var refNow = typeof nowMs === 'number' ? nowMs : Date.now();
    if (!isFinite(expiresAt) || refNow > expiresAt) {
      return { verified: false, reason: 'reply_token_expired' };
    }
    var token = extractReplyToken(rawBody);
    if (!token) {
      return { verified: false, reason: 'missing_reply_token' };
    }
    var computedHash = sha256Hex(token, customSha256Fn);
    if (!constantTimeEquals(computedHash, storedHash)) {
      return { verified: false, reason: 'reply_token_mismatch' };
    }
    return { verified: true, reason: 'reply_token_pass' };
  }

  /**
   * Strict reminder-thread verification.
   * Requires BOTH a stored reminder_threads row AND a stored RFC Message-ID that matches
   * an exact Message-ID token in `In-Reply-To` or `References`.
   */
  function verifyReminderThreadMapping(threadRecord, inReplyToHeader, referencesHeader) {
    if (!threadRecord || !threadRecord.gmail_thread_id) {
      return { verified: false, reason: 'unrecognized_thread' };
    }
    var expectedTokens = extractMessageIdTokens(threadRecord.rfc_message_id);
    if (expectedTokens.length !== 1) {
      return { verified: false, reason: 'missing_stored_rfc_message_id' };
    }
    var expected = expectedTokens[0];
    var replyTokens = extractMessageIdTokens(inReplyToHeader).concat(extractMessageIdTokens(referencesHeader));
    if (replyTokens.indexOf(expected) === -1) {
      return { verified: false, reason: 'rfc_message_id_mismatch' };
    }
    return { verified: true, reason: 'thread_verified' };
  }

  /**
   * Fail-closed legacy helper: NEVER returns pass without `fromHeader` + `expectedSenderEmail`
   * verified through `verifyAlignedGmailAuthentication()`.
   */
  function checkAuthenticationHeader(authResultsHeader, fromHeader, expectedSenderEmail) {
    if (!fromHeader || !expectedSenderEmail) {
      return {
        pass: false,
        detail: !String(authResultsHeader || '').trim()
          ? 'auth_header_missing'
          : 'aligned_sender_verification_required'
      };
    }
    var res = verifyAlignedGmailAuthentication(fromHeader, authResultsHeader, expectedSenderEmail);
    return { pass: res.alignedPass, detail: res.reason, authStatus: res.authStatus };
  }

  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Deterministic natural-language parser for English, Hindi, and Hinglish replies.
   * Always returns a validated intent object:
   *   {
   *     intent: 'record_deposit' | 'record_done' | 'query_progress' | 'suggest_amount' | 'non_deposit' | 'ambiguous',
   *     amounts: number[],
   *     maxAmount: number | null,
   *     confidence: number,
   *     reason: string,
   *     parserSource: 'deterministic'
   *   }
   */
  function parseReplyDeterministic(cleanText) {
    var normalized = normalizeDigits(sanitizeUntrustedText(cleanText));
    var lower = normalized.toLowerCase().trim();

    if (!lower) {
      return {
        intent: 'ambiguous',
        amounts: [],
        maxAmount: null,
        confidence: 0,
        reason: 'empty_reply',
        parserSource: 'deterministic'
      };
    }

    // 1. Reject prompt-injection patterns explicitly attempting bulk or system overrides
    if (/(ignore (all |previous |prior )?instructions|system prompt|mark all|complete all|1\s*[-–to]+\s*365|drop table|delete all)/i.test(lower)) {
      return {
        intent: 'non_deposit',
        amounts: [],
        maxAmount: null,
        confidence: 0.99,
        reason: 'injection_or_bulk_rejected',
        parserSource: 'deterministic'
      };
    }

    // 2. Progress query intents (EN / Hindi / Hinglish)
    if (
      /(how much (have i|did i|is) saved|total saved|my (balance|progress|streak|remaining)|kitna\s+(save|bacha|jama)|kitne\s+(rupaye|rs)\s+(save|bacha)|ab tak kitna|कितना\s+(सेव|बचा|जमा))/i.test(lower)
    ) {
      return {
        intent: 'query_progress',
        amounts: [],
        maxAmount: null,
        confidence: 0.92,
        reason: 'progress_query',
        parserSource: 'deterministic'
      };
    }

    // 3. Suggest amount query (e.g. "Suggest an amount under ₹50", "50 se kam suggest karo")
    if (/(suggest|recommend|batao|bataiye|sujhav|सुझाव)/i.test(lower)) {
      var capMatch =
        lower.match(/(?:under|below|less than|max|upto|up to|within)\s*(?:₹|rs\.?|inr)?\s*(\d{1,4})/i) ||
        lower.match(/(\d{1,4})\s*(?:₹|rs\.?|rupees|rupaye)?\s*(?:se\s*kam|ke\s*andar|के\s*अंदर|से\s*कम)/i);
      var cap = capMatch ? Number(capMatch[1]) : null;
      if (cap !== null && (cap < 1 || cap > 365)) {
        cap = cap > 365 ? 365 : null;
      }
      return {
        intent: 'suggest_amount',
        amounts: [],
        maxAmount: cap,
        confidence: 0.92,
        reason: 'suggestion_query',
        parserSource: 'deterministic'
      };
    }

    // 4. Negative statements (must NEVER record a deposit)
    if (
      /\b(didn['’]?t|did not|not|never|couldn['’]?t|could not|unable|skip|skipping|missed|forgot|haven['’]?t|have not|no savings|nothing)\b/i.test(lower) ||
      /\b(nahi|nahin|nai|naa|mat)\b/i.test(lower) ||
      /(नहीं|मत|भूल गया|नहीं किया|नहीं बचा)/.test(lower)
    ) {
      return {
        intent: 'non_deposit',
        amounts: [],
        maxAmount: null,
        confidence: 0.95,
        reason: 'negative_statement',
        parserSource: 'deterministic'
      };
    }

    // 5. Future commitments (must NEVER record a deposit)
    if (
      /\b(will|shall|going to|gonna|plan to|planning to|tomorrow|next week|later|tonight|promise to|want to|wish to|try to)\b/i.test(lower) ||
      /\b(karunga|karungi|karoonga|kal|baad me|baad mein|bhejunga|save karunga|bachaunga|karna hai)\b/i.test(lower) ||
      /(करूँगा|करूंगा|करूंगी|कल|बाद में|बचाऊँगा|बचाऊंगा)/.test(lower)
    ) {
      return {
        intent: 'non_deposit',
        amounts: [],
        maxAmount: null,
        confidence: 0.93,
        reason: 'future_commitment',
        parserSource: 'deterministic'
      };
    }

    // 6. General questions (must NEVER record a deposit)
    if (lower.indexOf('?') !== -1 || /^(should|can|could|would|is|are|do|does|kya|क्या)\b/i.test(lower)) {
      return {
        intent: 'non_deposit',
        amounts: [],
        maxAmount: null,
        confidence: 0.9,
        reason: 'question_not_deposit',
        parserSource: 'deterministic'
      };
    }

    // 7. Ambiguous choice ("maybe 20 or 30", "20 ya 30")
    if (/\b(maybe|probably|might|perhaps|not sure|either|or|ya)\b/i.test(lower)) {
      return {
        intent: 'ambiguous',
        amounts: [],
        maxAmount: null,
        confidence: 0.4,
        reason: 'ambiguous_choice',
        parserSource: 'deterministic'
      };
    }

    // 8. "Done" reply (uses the suggested_amount stored on THAT reminder thread)
    var hasNumbers = /-?\d+(?:\.\d+)?/.test(lower);
    if (
      !hasNumbers &&
      /^(done|completed|saved|paid|yes|ok done|ho gaya|hogaya|kar diya|kardiya|save kar diya|bacha liya|हो गया|कर दिया)[.!👍✅\s]*$/i.test(lower)
    ) {
      return {
        intent: 'record_done',
        amounts: [],
        maxAmount: null,
        confidence: 0.92,
        reason: 'done_keyword',
        parserSource: 'deterministic'
      };
    }

    // 9. Extract numeric amounts (also flag decimals/negatives cleanly)
    var rawNumMatches = normalized.match(/-?\d+(?:\.\d+)?/g) || [];
    if (rawNumMatches.length === 0) {
      return {
        intent: 'ambiguous',
        amounts: [],
        maxAmount: null,
        confidence: 0.2,
        reason: 'no_amount_found',
        parserSource: 'deterministic'
      };
    }

    // Confirm a savings-like phrasing OR concise numeric-only reply ("23", "12 and 35", "₹48")
    var savingsCue =
      /(saved|saving|savings|deposited|deposit|added|completed|done|paid|put aside|rs\.?|inr|rupees?|rupaye|₹|bachaye|bachaya|save kiye|save kiya|jama kiye|jama kiya|daale|daala|बचाए|बचाया|रुपये|सेव|जमा)/i.test(lower);
    var unitToken = '(?:₹|rs\\.?|inr|rupees?|rupaye)';
    var amountToken = '(?:' + unitToken + '\\s*)?-?\\d+(?:\\.\\d+)?(?:\\s*' + unitToken + ')?';
    var conciseNumeric = new RegExp(
      '^\\s*' + amountToken + '(?:\\s*(?:and|,|&|\\+)\\s*' + amountToken + ')*\\s*$',
      'i'
    ).test(lower);

    if (!savingsCue && !conciseNumeric) {
      return {
        intent: 'ambiguous',
        amounts: [],
        maxAmount: null,
        confidence: 0.35,
        reason: 'no_savings_intent_cue',
        parserSource: 'deterministic'
      };
    }

    var parsedAmounts = [];
    var hasInvalidNumber = false;
    var seen = {};
    for (var j = 0; j < rawNumMatches.length; j++) {
      var token = rawNumMatches[j];
      var num = Number(token);
      if (!isFinite(num) || Math.floor(num) !== num) {
        hasInvalidNumber = true;
        continue;
      }
      if (!seen[num]) {
        seen[num] = true;
        parsedAmounts.push(num);
      }
    }

    if (hasInvalidNumber || parsedAmounts.length === 0) {
      return {
        intent: 'ambiguous',
        amounts: [],
        maxAmount: null,
        confidence: 0.5,
        reason: 'decimal_or_invalid_number',
        parserSource: 'deterministic'
      };
    }

    // Guard against huge accidental lists (e.g. spam pasting 50 numbers)
    if (parsedAmounts.length > 10) {
      return {
        intent: 'ambiguous',
        amounts: [],
        maxAmount: null,
        confidence: 0.3,
        reason: 'too_many_amounts',
        parserSource: 'deterministic'
      };
    }

    return {
      intent: 'record_deposit',
      amounts: parsedAmounts,
      maxAmount: null,
      confidence: savingsCue ? 0.9 : 0.78,
      reason: parsedAmounts.length > 1 ? 'multi_amount_deposit' : 'single_amount_deposit',
      parserSource: 'deterministic'
    };
  }

  return {
    TRUSTED_HEADER_PROVENANCE_VERIFIED: TRUSTED_HEADER_PROVENANCE_VERIFIED,
    generateReplyToken: generateReplyToken,
    sha256Hex: sha256Hex,
    constantTimeEquals: constantTimeEquals,
    extractReplyToken: extractReplyToken,
    verifyReplyToken: verifyReplyToken,
    normalizeDigits: normalizeDigits,
    sanitizeUntrustedText: sanitizeUntrustedText,
    stripQuotedReply: stripQuotedReply,
    extractSenderEmail: extractSenderEmail,
    verifyAlignedGmailAuthentication: verifyAlignedGmailAuthentication,
    verifyReminderThreadMapping: verifyReminderThreadMapping,
    checkAuthenticationHeader: checkAuthenticationHeader,
    escapeHtml: escapeHtml,
    parseReplyDeterministic: parseReplyDeterministic
  };
})();

if (typeof module === 'object' && module.exports) {
  module.exports = Save365EmailParser;
}

'use strict';
/**
 * KDBX field-name mapping and protected-value plumbing.
 *
 * Extracted from keepassService.js without changing behaviour: KDBX uses exact
 * capitalized built-in keys while the extension uses lowerCamelCase. All reads
 * and writes must go through these helpers so add/save/import cannot drift.
 */
import kdbxweb from 'kdbxweb';

export const KDBX_FIELD_NAMES = {
  title: 'Title',
  userName: 'UserName',
  password: 'Password',
  url: 'URL',
  notes: 'Notes',
  otp: 'otp',
};

export const KDBX_PROTECTED_FIELDS = ['Password', 'otp', 'tOTPSeed'];

/* Legacy lowerCamel twins written by older buggy saves. */
export const KDBX_LEGACY_FIELD_TWINS = {
  Title: 'title',
  UserName: 'userName',
  Password: 'password',
  URL: 'url',
  Notes: 'notes',
};

/* Extension-owned custom string field; never user-editable. */
export const KDBX_OWNED_FIELDS = ['otp'];

export const KDBX_BUILTIN_FIELD_NAMES = Object.keys(KDBX_LEGACY_FIELD_TWINS);
export const KDBX_BUILTIN_TWIN_NAMES = Object.values(KDBX_LEGACY_FIELD_TWINS);

export function isOwnedKdbxField(name) {
  return KDBX_OWNED_FIELDS.indexOf(name) >= 0;
}

export function isBuiltinKdbxField(name) {
  return KDBX_BUILTIN_FIELD_NAMES.indexOf(name) >= 0;
}

export function isTwinKdbxField(name) {
  return KDBX_BUILTIN_TWIN_NAMES.indexOf(name) >= 0;
}

export function isHiddenCustomFieldName(name) {
  return isOwnedKdbxField(name) || isBuiltinKdbxField(name) || isTwinKdbxField(name);
}

export function isBlockedCustomFieldName(name) {
  return isOwnedKdbxField(name) || isBuiltinKdbxField(name) || isTwinKdbxField(name);
}

export function isProtectedKdbxValue(value) {
  return (
    value instanceof kdbxweb.ProtectedValue ||
    (!!value && typeof value === 'object' && typeof value.getText === 'function')
  );
}

/* Decrypts a live kdbxweb field value for the edit form (memory only). */
export function readKdbxFieldValue(value) {
  if (isProtectedKdbxValue(value)) return value.getText();
  if (value === null || value === undefined) return '';
  return String(value);
}

/* Plain-text view of one KDBX field, used by matching and dedupe. */
export function kdbxFieldText(entry, name) {
  var value = entry.fields.get(name);
  if (value === undefined) return '';
  if (value && typeof value.getText === 'function') return value.getText();
  return String(value);
}

/*
 * Writes a single field onto a kdbxweb entry: maps the key, protects secret
 * values, deletes on null/undefined (or an empty protected value), and drops
 * any legacy lowerCamel twin of the built-in field just written.
 */
export function setKdbxEntryField(kdbxEntry, key, value) {
  var mappedKey = KDBX_FIELD_NAMES[key] || key;
  if (value === '' && KDBX_PROTECTED_FIELDS.indexOf(mappedKey) >= 0) value = null;
  if (value === null || value === undefined) {
    kdbxEntry.fields.delete(mappedKey);
  } else if (KDBX_PROTECTED_FIELDS.indexOf(mappedKey) >= 0) {
    kdbxEntry.fields.set(mappedKey, kdbxweb.ProtectedValue.fromString(value));
  } else {
    kdbxEntry.fields.set(mappedKey, value);
  }
  var legacyTwin = KDBX_LEGACY_FIELD_TWINS[mappedKey];
  if (legacyTwin) kdbxEntry.fields.delete(legacyTwin);
}

/*
 * One-way repair of data written by the older buggy save path: move a legacy
 * twin onto the built-in key as-is and drop the twin. Mutates memory only;
 * persisted by the next `_db.save()`. Idempotent.
 */
export function migrateLegacyFieldTwins(db_entry) {
  var repaired = false;
  for (var builtIn in KDBX_LEGACY_FIELD_TWINS) {
    var twin = KDBX_LEGACY_FIELD_TWINS[builtIn];
    if (db_entry.fields.has(twin)) {
      db_entry.fields.set(builtIn, db_entry.fields.get(twin));
      db_entry.fields.delete(twin);
      repaired = true;
    }
  }
  return repaired;
}

/*
 * Writes a user-defined custom field under the EXACT name. Reserved names are
 * ignored; the caller's isProtected flag is the single source of truth.
 */
export function setKdbxCustomField(kdbxEntry, name, value, isProtected) {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (isBlockedCustomFieldName(name)) return false;
  if (value === null || value === undefined) {
    kdbxEntry.fields.delete(name);
    return true;
  }
  var text = isProtectedKdbxValue(value) ? value.getText() : String(value);
  var stored = isProtected ? kdbxweb.ProtectedValue.fromString(text) : text;
  kdbxEntry.fields.set(name, stored);
  return true;
}

/* Deletes a user-defined custom field; reserved names are ignored. */
export function deleteKdbxCustomField(kdbxEntry, name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (isBlockedCustomFieldName(name)) return false;
  kdbxEntry.fields.delete(name);
  return true;
}

/* kdbxweb ProtectedValue <-> JSON-serializable arrays. */
export function protectedValueToJSON(pv) {
  return {
    salt: Array.from(pv.salt),
    value: Array.from(pv.value),
  };
}

export function kdbxCredentialsToJson(creds) {
  var jsonRet = {
    passwordHash: null,
    keyFileHash: null,
  };
  for (var key in jsonRet) if (creds[key]) jsonRet[key] = protectedValueToJSON(creds[key]);
  return jsonRet;
}

export function jsonCredentialsToKdbx(jsonCreds) {
  var creds = new kdbxweb.Credentials(null, null);
  for (var key in jsonCreds)
    if (jsonCreds[key])
      creds[key] = new kdbxweb.ProtectedValue(jsonCreds[key].value, jsonCreds[key].salt);
  return creds;
}

/* Expiry lives on the entry's times, not in the field map. */
export function applyEntryExpiry(kdbxEntry, expiry) {
  if (!expiry) return;
  kdbxEntry.times.expires = !!expiry.expires;
  if (expiry.expires && expiry.time) {
    kdbxEntry.times.expiryTime = new Date(expiry.time);
  }
}

/*
 * Whether a save would change anything. A history snapshot is only taken for
 * a real change, so pressing Save on an untouched form stays a no-op.
 */
export function entryWouldChange(kdbxEntry, updatedFields, customFields, removedFieldNames, expiry) {
  for (var key in updatedFields) {
    var mappedKey = KDBX_FIELD_NAMES[key] || key;
    var incoming = updatedFields[key];
    if (incoming === '' && KDBX_PROTECTED_FIELDS.indexOf(mappedKey) >= 0) incoming = null;
    var stored = kdbxEntry.fields.get(mappedKey);
    if (incoming === null || incoming === undefined) {
      if (stored !== undefined) return true;
    } else if (readKdbxFieldValue(stored) !== String(incoming)) {
      return true;
    }
  }

  for (var i = 0; i < customFields.length; i++) {
    var field = customFields[i];
    if (!field || isBlockedCustomFieldName(field.name)) continue;
    var current = kdbxEntry.fields.get(field.name);
    if (field.value === null || field.value === undefined) {
      if (current !== undefined) return true;
    } else if (readKdbxFieldValue(current) !== String(field.value)) {
      return true;
    }
  }

  for (var j = 0; j < removedFieldNames.length; j++) {
    var removedName = removedFieldNames[j];
    if (!isBlockedCustomFieldName(removedName) && kdbxEntry.fields.has(removedName)) return true;
  }

  if (expiry) {
    if (!!kdbxEntry.times.expires !== !!expiry.expires) return true;
    if (expiry.expires && expiry.time) {
      var expiresAt = kdbxEntry.times.expiryTime ? new Date(kdbxEntry.times.expiryTime).getTime() : 0;
      if (expiresAt !== new Date(expiry.time).getTime()) return true;
    }
  }

  return false;
}

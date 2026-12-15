const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const axios = require('axios');
const path = require('path');
const User = require('../models/User');
const Role = require('../models/Role');
const RefreshToken = require('../models/RefreshToken');
const VtStaffDetail = require('../models/VtStaffDetail');
const Attendance = require('../models/Attendance');
const Headmaster = require('../models/Headmaster');
const Deo = require('../models/Deo');
const Vtp = require('../models/Vtp');
const Report = require('../models/Report');
const { pool } = require('../config/db');
const {
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
  getRefreshTokenExpiry,
  generateDeviceChangeToken,
} = require('../utils/jwtUtils');
const { toIST } = require('../utils/timeUtils');
const { validateDeviceId, hashDeviceId } = require('../utils/deviceUtils');
const { SCHOOL_RADIUS_METERS, parseCoordinates, getDistanceInMeters, isTrue } = require('../utils/locationUtils');
const { extractDescriptorFromFile, encryptDescriptor } = require('../utils/faceUtils');

const VT_ROLE_NAME = 'vocational_teacher';
const VTP_ROLE_NAME = 'vocational_teacher_provider';
const SSO_ONLY_ROLES = new Set(['headmaster', 'deo', 'admin', 'super_admin']);

const normalizeSsoRole = (value) => String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
const getSsoIdentityType = (exchange) => {
  const declaredType = normalizeSsoRole(exchange?.identity_type);
  if (exchange?.teacher && !exchange?.user) return 'teacher';
  if (exchange?.user && !exchange?.teacher) return 'system_user';
  if (['system_user', 'systemuser', 'user'].includes(declaredType)) return 'system_user';
  return declaredType;
};

const createSsoError = (message, statusCode = 403, code = 'SSO_ACCESS_DENIED') =>
  Object.assign(new Error(message), { statusCode, code });

const findSsoLocalUserByEmail = async (email) => {
  if (!email) return null;
  const result = await pool.query(`
    SELECT u.id, u.name, u.email, u.phone, u.is_active, u.profile_photo, u.udise_code,
      r.id AS role_id, r.name AS role_name
    FROM users u
    JOIN roles r ON r.id = u.role_id
    WHERE LOWER(TRIM(u.email)) = LOWER(TRIM($1))
    LIMIT 1
  `, [email]);
  return result.rows[0] || null;
};

const findSsoLocalUserByPhone = async (phone) => {
  if (!phone) return null;
  const user = await User.findByPhone(String(phone));
  if (!user) return null;
  return User.findById(user.id);
};

const createSsoLocalUser = async ({ name, email, phone, roleName, udiseCode = null, vtpId = null }) => {
  const role = await Role.findByName(roleName);
  if (!role) throw createSsoError('The matching portal role is not configured.', 500, 'SSO_ROLE_NOT_CONFIGURED');

  const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
  const created = await User.create({
    name: name || roleName,
    email,
    phone: phone || null,
    password_hash: passwordHash,
    role_id: role.id,
    udise_code: udiseCode,
    vtp_id: vtpId,
    is_active: true,
  });
  return User.findById(created.id);
};

const profileValue = (profile, ...keys) => {
  for (const key of keys) {
    if (profile?.[key] !== undefined && profile[key] !== null && String(profile[key]).trim()) {
      return String(profile[key]).trim();
    }
  }
  return '';
};

const createSsoLocalEmail = (roleName, identityKey) => {
  const identityHash = crypto.createHash('sha256')
    .update(String(identityKey).trim().toLowerCase())
    .digest('hex')
    .slice(0, 24);
  return `vsk-${roleName}-${identityHash}@sso.local`;
};

const resolvePrincipalSsoUser = async (profile, identityType) => {
  const teacherCode = profileValue(profile, 'teacher_code', 'teacherCode', 'code', 'username');
  const email = profileValue(profile, 'email');
  const phone = profileValue(profile, 'phone', 'mobile');
  if (!teacherCode && !email && !phone) {
    throw createSsoError('The SSO account is not linked to a Principal record.');
  }

  const principalResult = await pool.query(`
    SELECT * FROM headmasters
    WHERE ($1::text <> '' AND UPPER(TRIM(teacher_code)) = UPPER(TRIM($1)))
       OR ($2::text <> '' AND LOWER(TRIM(email)) = LOWER(TRIM($2)))
       OR ($3::text <> '' AND mobile::text = $3)
    ORDER BY CASE WHEN $1::text <> '' AND UPPER(TRIM(teacher_code)) = UPPER(TRIM($1)) THEN 0 ELSE 1 END
    LIMIT 1
  `, [teacherCode, email, phone]);
  const principal = principalResult.rows[0];
  if (!principal) throw createSsoError('The SSO account is not linked to a Principal record.');

  const udiseCode = String(principal.udise_code || '').trim();
  if (!udiseCode) throw createSsoError('Your school is not mapped to this Principal account.', 403, 'SCHOOL_NOT_MAPPED');

  const vtResult = await pool.query(`
    SELECT 1 FROM vt_staff_details
    WHERE CAST(udise_code AS text) = $1
      AND is_active = TRUE
    LIMIT 1
  `, [udiseCode]);
  if (!vtResult.rowCount) {
    throw createSsoError('Principal login is available only for schools with an active VT.', 403, 'SCHOOL_HAS_NO_ACTIVE_VT');
  }

  let user = await findSsoLocalUserByEmail(principal.email);
  if (!user) user = await findSsoLocalUserByPhone(principal.mobile);
  if (user && (user.role_name !== 'headmaster' || String(user.udise_code || '') !== udiseCode)) {
    throw createSsoError('The Principal account is linked to a conflicting portal profile.', 403, 'SSO_PROFILE_MISMATCH');
  }
  if (!user) {
    user = await createSsoLocalUser({
      name: principal.t_name,
      email: principal.email || `${principal.teacher_code}@headmaster.local`,
      phone: principal.mobile,
      roleName: 'headmaster',
      udiseCode: principal.udise_code,
    });
  }
  if (!user?.is_active) throw createSsoError('Your portal account is inactive.', 403, 'ACCOUNT_INACTIVE');

  return {
    user,
    details: {
      teacher_code: principal.teacher_code,
      school_name: principal.school_name,
      block_name: principal.block_name,
      district_name: principal.district_name,
    },
    roleName: 'headmaster',
    identityType,
  };
};

const resolveDeoSsoUser = async (profile, fallbackIdentifier = '') => {
  let email = profileValue(profile, 'email', 'email_id', 'user_email');
  let phone = profileValue(profile, 'phone', 'mobile', 'mobile_number', 'contact_number');
  const loginIdentifier = profileValue(profile, 'username', 'user_name', 'login_id') || String(fallbackIdentifier || '').trim();

  // Some IdP system-user profiles omit email/mobile and only return username.
  // Use the submitted identifier only to resolve it against the DEO master list.
  if (!email && !phone) {
    if (loginIdentifier.includes('@')) email = loginIdentifier;
    else if (/^\+?\d+$/.test(loginIdentifier)) phone = loginIdentifier.replace(/^\+/, '');
  }
  if (!email && !phone) throw createSsoError('The SSO account is not linked to a DEO record.');

  const findDeoRecord = async (lookupEmail, lookupPhone) => pool.query(`
    SELECT * FROM mst_deo
    WHERE ($1::text <> '' AND LOWER(TRIM(email)) = LOWER(TRIM($1)))
       OR ($2::text <> '' AND mobile::text = $2)
    ORDER BY CASE WHEN $1::text <> '' AND LOWER(TRIM(email)) = LOWER(TRIM($1)) THEN 0 ELSE 1 END
    LIMIT 1
  `, [lookupEmail, lookupPhone]);
  let deoResult = await findDeoRecord(email, phone);
  let deo = deoResult.rows[0];

  const submittedIdentifier = String(fallbackIdentifier || '').trim();
  if (!deo && submittedIdentifier && submittedIdentifier !== loginIdentifier) {
    const fallbackEmail = submittedIdentifier.includes('@') ? submittedIdentifier : '';
    const fallbackPhone = /^\+?\d+$/.test(submittedIdentifier) ? submittedIdentifier.replace(/^\+/, '') : '';
    if (fallbackEmail || fallbackPhone) {
      deoResult = await findDeoRecord(fallbackEmail, fallbackPhone);
      deo = deoResult.rows[0];
    }
  }
  if (!deo) throw createSsoError('The SSO account is not linked to a DEO record.');

  let user = await findSsoLocalUserByEmail(deo.email);
  if (!user) user = await findSsoLocalUserByPhone(deo.mobile);
  if (user && user.role_name !== 'deo') {
    throw createSsoError('The DEO account is linked to a conflicting portal profile.', 403, 'SSO_PROFILE_MISMATCH');
  }
  if (!user) {
    user = await createSsoLocalUser({
      name: deo.deo_name,
      email: deo.email || `${deo.mobile}@deo.local`,
      phone: deo.mobile,
      roleName: 'deo',
    });
  }
  if (!user?.is_active) throw createSsoError('Your portal account is inactive.', 403, 'ACCOUNT_INACTIVE');

  return {
    user,
    details: { district_cd: deo.district_cd, district_name: deo.district_name, designation: deo.designation },
    roleName: 'deo',
    identityType: 'system_user',
  };
};

const resolveAdminSsoUser = async (profile, fallbackIdentifier = '') => {
  const email = profileValue(profile, 'email');
  const phone = profileValue(profile, 'phone', 'mobile');
  const identityKey = profileValue(profile, 'id', 'user_id', 'uid', 'username', 'user_name', 'login_id', 'code')
    || fallbackIdentifier || phone || email;
  if (!identityKey) throw createSsoError('The SSO account has no stable identity linked to an Admin account.');

  const localEmail = email || createSsoLocalEmail('admin', identityKey);
  let user = email ? await findSsoLocalUserByEmail(email) : null;
  if (!user && phone) user = await findSsoLocalUserByPhone(phone);
  if (!user && !email) user = await findSsoLocalUserByEmail(localEmail);
  if (user && user.role_name !== 'admin') {
    throw createSsoError('The SSO account is not linked to an Admin account.', 403, 'SSO_PROFILE_MISMATCH');
  }
  if (user && !user.is_active) throw createSsoError('Your portal account is inactive.', 403, 'ACCOUNT_INACTIVE');

  if (!user) {
    user = await createSsoLocalUser({
      name: profileValue(profile, 'name', 'full_name') || 'Admin',
      email: localEmail,
      phone,
      roleName: 'admin',
    });
  }
  if (!user?.is_active) throw createSsoError('Your portal account is inactive.', 403, 'ACCOUNT_INACTIVE');
  return { user, details: {}, roleName: 'admin', identityType: 'system_user' };
};

const resolveDeveloperSsoUser = async (profile, fallbackIdentifier = '') => {
  const email = profileValue(profile, 'email');
  const phone = profileValue(profile, 'phone', 'mobile');
  const identityKey = profileValue(profile, 'id', 'user_id', 'uid', 'username', 'user_name', 'login_id', 'code')
    || fallbackIdentifier || phone || email;
  if (!identityKey) throw createSsoError('The SSO Developer account has no stable identity identifier.');

  const role = await Role.findByName('super_admin');
  if (!role) throw createSsoError('The Developer portal role is not configured.', 500, 'SSO_ROLE_NOT_CONFIGURED');

  const localEmail = email || createSsoLocalEmail('developer', identityKey);
  let user = email ? await findSsoLocalUserByEmail(email) : null;
  if (!user && phone) user = await findSsoLocalUserByPhone(phone);
  if (!user && !email) user = await findSsoLocalUserByEmail(localEmail);
  if (user && !['programmer', 'admin', 'super_admin'].includes(user.role_name)) {
    throw createSsoError('The Developer account is linked to a conflicting portal profile.', 403, 'SSO_PROFILE_MISMATCH');
  }
  if (user && !user.is_active) throw createSsoError('Your portal account is inactive.', 403, 'ACCOUNT_INACTIVE');

  if (!user) {
    user = await createSsoLocalUser({
      name: profileValue(profile, 'name', 'full_name') || 'Developer',
      email: localEmail,
      phone,
      roleName: 'super_admin',
    });
  } else if (user.role_name !== 'super_admin') {
    const updated = await pool.query('UPDATE users SET role_id = $1, updated_at = NOW() WHERE id = $2 RETURNING id', [role.id, user.id]);
    user = updated.rowCount ? await User.findById(user.id) : null;
  }

  if (!user?.is_active || user.role_name !== 'super_admin') {
    throw createSsoError('The Developer portal account could not be activated.', 403, 'SSO_PROFILE_MISMATCH');
  }
  return { user, details: {}, roleName: 'super_admin', identityType: 'system_user' };
};

const resolveSsoIdentity = async (exchange) => {
  const identityType = getSsoIdentityType(exchange);
  const profile = identityType === 'teacher' ? exchange.teacher : exchange.user;
  if (!profile || typeof profile !== 'object') {
    throw createSsoError('The identity provider returned an incomplete account profile.', 502, 'SSO_PROFILE_INVALID');
  }

  if (identityType === 'teacher') return resolvePrincipalSsoUser(profile, identityType);
  if (identityType !== 'system_user') {
    throw createSsoError('The identity provider returned an unsupported account type.', 403, 'SSO_IDENTITY_NOT_ALLOWED');
  }

  const remoteRole = normalizeSsoRole(profileValue(profile, 'role_name', 'role', 'role_code'));
  if (['headmaster', 'principal'].includes(remoteRole)) return resolvePrincipalSsoUser(profile, identityType);
  if (['deo', 'district_education_officer'].includes(remoteRole)) return resolveDeoSsoUser(profile);
  if (remoteRole === 'admin') return resolveAdminSsoUser(profile);
  if (['developer', 'super_admin', 'superadmin'].includes(remoteRole)) return resolveDeveloperSsoUser(profile);
  throw createSsoError('This VSK account role cannot access this portal.', 403, 'SSO_ROLE_NOT_ALLOWED');
};

const resolveSsoIdentityForRole = async (exchange, requestedRole, fallbackIdentifier = '') => {
  const identityType = getSsoIdentityType(exchange);
  const profile = identityType === 'teacher' ? exchange.teacher : exchange.user;
  if (!profile || typeof profile !== 'object') {
    throw createSsoError('The identity provider returned an incomplete account profile.', 502, 'SSO_PROFILE_INVALID');
  }

  if (requestedRole === 'headmaster' && identityType === 'teacher') {
    return resolvePrincipalSsoUser(profile, identityType);
  }
  if (identityType !== 'system_user') {
    throw createSsoError('This VSK account does not match the selected login role.', 403, 'SSO_ROLE_MISMATCH');
  }

  // DEO access is allow-listed by mst_deo identity mapping. IdP role labels
  // vary by source system, so don't reject a valid DEO account by label alone.
  if (requestedRole === 'deo') {
    return resolveDeoSsoUser(profile, fallbackIdentifier);
  }

  const remoteRole = normalizeSsoRole(profileValue(profile, 'role_name', 'role', 'role_code'));
  if (requestedRole === 'headmaster' && ['headmaster', 'principal'].includes(remoteRole)) {
    return resolvePrincipalSsoUser(profile, identityType);
  }
  if (requestedRole === 'admin' && remoteRole === 'admin') return resolveAdminSsoUser(profile, fallbackIdentifier);
  if (requestedRole === 'admin' && ['developer', 'super_admin', 'superadmin'].includes(remoteRole)) {
    return resolveDeveloperSsoUser(profile, fallbackIdentifier);
  }

  throw createSsoError('This VSK account does not match the selected login role.', 403, 'SSO_ROLE_MISMATCH');
};

const createSsoPortalSession = async ({ user, details, roleName }, ssoBindCode = '') => {
  const permissions = await User.getEffectivePermissions(user.role_id, user.id);
  const tokenPayload = {
    id: user.id,
    email: user.email,
    role: roleName,
    role_id: user.role_id,
    auth_method: 'sso',
  };
  const accessToken = generateAccessToken(tokenPayload);
  const refreshToken = generateRefreshToken(tokenPayload);
  await RefreshToken.create(user.id, refreshToken, getRefreshTokenExpiry());

  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: roleName,
      role_id: user.role_id,
      udise_code: user.udise_code,
      profile_photo: user.profile_photo,
      permissions,
      auth_method: 'sso',
    },
    ...(roleName === 'headmaster' ? { headmaster_details: details } : {}),
    ...(roleName === 'deo' ? { deo_details: details } : {}),
    tokens: { access_token: accessToken, refresh_token: refreshToken },
    ...(ssoBindCode ? { sso_bind_code: ssoBindCode } : {}),
  };
};

const verifyVtDevice = async (user, deviceId) => {
  if (!validateDeviceId(deviceId)) return { error: 'A valid device_id (8-255 characters) is required.' };
  const requestedHash = hashDeviceId(deviceId);
  if (!user.device_id_hash) {
    const bound = await pool.query(`UPDATE users SET device_id_hash = $1, device_bound_at = NOW(),
      device_updated_at = NOW(), updated_at = NOW() WHERE id = $2 AND device_id_hash IS NULL
      RETURNING device_id_hash`, [requestedHash, user.id]);
    if (bound.rowCount) user.device_id_hash = requestedHash;
    else {
      const current = await pool.query('SELECT device_id_hash FROM users WHERE id = $1', [user.id]);
      user.device_id_hash = current.rows[0]?.device_id_hash;
    }
  }
  if (user.device_id_hash !== requestedHash) {
    return { mismatch: true, token: generateDeviceChangeToken({ id: user.id, requested_device_hash: requestedHash }) };
  }
  return { verified: true };
};

const deviceMismatchResponse = (res, token) => res.status(403).json({
  status: false, code: 'DEVICE_MISMATCH',
  message: 'Different Device ID Detected, unable to login.',
  can_request_device_change: true, device_change_token: token,
});

const validateVtRegistrationLocation = async ({ phone, latitude, longitude, isFakeGPS } = {}) => {
  if (!phone || latitude === undefined || longitude === undefined || isFakeGPS === undefined) {
    return { httpStatus: 400, body: { status: false, code: 'MISSING_LOCATION_FIELDS', message: 'phone, latitude, longitude and isFakeGPS are required.' } };
  }
  if (isTrue(isFakeGPS)) {
    return { httpStatus: 403, body: { status: false, code: 'FAKE_GPS_DETECTED', message: 'Fake GPS is not allowed. Please disable fake GPS and try again.' } };
  }
  const coordinates = parseCoordinates(latitude, longitude);
  if (!coordinates) {
    return { httpStatus: 400, body: { status: false, code: 'INVALID_COORDINATES', message: 'Valid latitude and longitude are required.' } };
  }
  const vtStaff = await VtStaffDetail.findByMobile(phone);
  if (!vtStaff) {
    return { httpStatus: 404, body: { status: false, code: 'VT_NOT_FOUND', message: 'Your mobile number is not found in the approved Vocational Trainer list.' } };
  }
  if (vtStaff.is_active === false) {
    return { httpStatus: 403, body: { status: false, code: 'VT_INACTIVE', message: 'Your Vocational Trainer profile is inactive. Contact your VTP.' } };
  }
  if (!vtStaff.udise_code) {
    return { httpStatus: 400, body: { status: false, code: 'UDISE_NOT_MAPPED', message: 'Your school UDISE code is not mapped. Contact administrator.' } };
  }
  const school = await VtStaffDetail.findSchoolLocationByUdise(vtStaff.udise_code);
  if (!school) {
    return { httpStatus: 404, body: { status: false, code: 'SCHOOL_NOT_FOUND', message: 'School information was not found for your UDISE code.' } };
  }
  const schoolCoordinates = parseCoordinates(school.latitude, school.longitude);
  if (!schoolCoordinates) {
    return { httpStatus: 400, body: { status: false, code: 'SCHOOL_LOCATION_NOT_CONFIGURED', message: 'School location is not configured. Contact administrator.' } };
  }
  const distance = Math.round(getDistanceInMeters(
    coordinates.latitude, coordinates.longitude,
    schoolCoordinates.latitude, schoolCoordinates.longitude
  ));
  if (distance > SCHOOL_RADIUS_METERS) {
    return { httpStatus: 403, body: {
      status: false, code: 'OUTSIDE_SCHOOL_RADIUS',
      message: `You are ${distance} meters away from the school location. Please come inside the school location within ${SCHOOL_RADIUS_METERS} meters to complete registration.`,
      data: { within_radius: false, distance_in_meters: distance, allowed_radius_in_meters: SCHOOL_RADIUS_METERS },
    } };
  }
  return { httpStatus: 200, vtStaff, coordinates, body: {
    status: true, message: 'You are inside the school location radius. You can proceed with registration.',
    data: { within_radius: true, distance_in_meters: distance, allowed_radius_in_meters: SCHOOL_RADIUS_METERS,
      teacher_code: vtStaff.teacher_code,
      udise_code: vtStaff.udise_code, school_name: school.school_name || vtStaff.school_name },
  } };
};

const validateRegistrationLocation = async (req, res) => {
  try {
    const result = await validateVtRegistrationLocation(req.body);
    return res.status(result.httpStatus).json(result.body);
  } catch (error) {
    console.error('Registration location validation error:', error.message);
    return res.status(500).json({ status: false, message: 'Server error while validating registration location.' });
  }
};

// ─── POST /api/auth/register ──────────────────────────────────────────────────
const register = async (req, res) => {
  const { name, email, phone, password, role_id, latitude, longitude, school_open_time, school_close_time, image, isFakeGPS, device_id } = req.body;

  if (!phone || !password) {
    return res.status(400).json({
      status: false,
      message: 'Phone number and password are required.',
    });
  }

  if (isFakeGPS === true) {
    return res.status(403).json({
      status: false,
      message: 'Fake GPS is not allowed. Please disable fake GPS and try again.'
    });
  }

  try {
    // ── Resolve role first so we know if this is a VT registration ───────────
    let resolvedRoleId = null;
    let roleName = null;
    let vtStaff = null;
    let finalName = name;
    let finalEmail = email;
    let finalUdise = req.body.udise_code;

    if (role_id) {
      const role = await Role.findActiveById(role_id);
      if (!role) {
        return res.status(400).json({ status: false, message: 'Invalid or inactive role_id.' });
      }
      const roleDetails = await Role.findById(role_id);
      resolvedRoleId = role.id;
      roleName = roleDetails?.name || null;
    } else {
      // Default to vocational_teacher when no role_id provided
      const defaultRole = await Role.findByName(VT_ROLE_NAME);
      resolvedRoleId = defaultRole?.id || null;
      roleName = defaultRole?.name || null;
    }

    // Profile photo is temporarily disabled for registration.
    // if ((roleName === VT_ROLE_NAME || roleName === 'headmaster') && !req.file) {
    //   return res.status(400).json({
    //     status: false,
    //     message: 'Profile image is required for registration.',
    //   });
    // }

    // ── GATE: If registering as vocational_teacher verify mobile in vt_staff_details ──
    if (roleName === VT_ROLE_NAME) {
      if (!phone) {
        return res.status(400).json({
          status: false,
          message: 'Mobile number (vt_mob) is required for Vocational Trainer registration.',
        });
      }

      // Check vt_mob exists in master data → vt_name is the teacher's name
      vtStaff = await VtStaffDetail.findByMobile(phone);
      if (!vtStaff) {
        return res.status(403).json({
          status: false,
          message: 'Registration not allowed. Your mobile number is not found in the approved Vocational Trainer list.',
        });
      }

      // Check not already registered
      const alreadyRegistered = await VtStaffDetail.isAlreadyRegistered(phone);
      if (alreadyRegistered) {
        return res.status(409).json({
          status: false,
          message: 'An account already exists for this mobile number.',
        });
      }

      // Auto-fill from master data:
      //   vt_name  → teacher's own name
      //   vt_email → teacher's email
      finalName = name || vtStaff.vt_name;
      finalEmail = email || vtStaff.vt_email || `${phone}@vt.local`;
      finalUdise = req.body.udise_code || vtStaff.udise_code;

    } else if (roleName === VTP_ROLE_NAME) {
      // VTP: organization_name is required so we can link them to vt_staff_details.vtp_name
      if (!name || !email) {
        return res.status(400).json({
          status: false,
          message: 'Name (organization name) and email are required for VT Provider registration.',
        });
      }
      const emailExists = await User.emailExists(email);
      if (emailExists) {
        return res.status(409).json({ status: false, message: 'An account with this email already exists.' });
      }

    } else if (roleName === 'headmaster') {
      if (!name || !email) {
        return res.status(400).json({ status: false, message: 'Name and email are required.' });
      }
      if (!req.body.udise_code) {
        return res.status(400).json({ status: false, message: 'School UDISE code is required for Headmaster registration.' });
      }
      if (!school_open_time || !school_close_time) {
        return res.status(400).json({ status: false, message: 'school_open_time and school_close_time are required for Headmaster registration.' });
      }
      const emailExists = await User.emailExists(email);
      if (emailExists) {
        return res.status(409).json({ status: false, message: 'An account with this email already exists.' });
      }
    } else {
      // All other roles: name + email required
      if (!name || !email) {
        return res.status(400).json({
          status: false,
          message: 'Name and email are required.',
        });
      }

      // Check duplicate email
      const emailExists = await User.emailExists(email);
      if (emailExists) {
        return res.status(409).json({
          status: false,
          message: 'An account with this email already exists.',
        });
      }
    }

    // Hash password
    const password_hash = await bcrypt.hash(password, 12);

    // ── Determine is_active and approval statuses ───────────────────────────
    // VTs start as inactive + pending on BOTH layers (HM + VTP) until both approve
    const isVt = roleName === VT_ROLE_NAME;
    if (isVt && !validateDeviceId(device_id)) {
      return res.status(400).json({ status: false, message: 'A valid device_id (8-255 characters) is required for VT registration.' });
    }
    let registrationCoordinates = null;
    if (isVt) {
      const locationValidation = await validateVtRegistrationLocation({ phone, latitude, longitude, isFakeGPS });
      if (locationValidation.httpStatus !== 200) {
        return res.status(locationValidation.httpStatus).json(locationValidation.body);
      }
      registrationCoordinates = locationValidation.coordinates;
    }
    const vtApprovalStatus = isVt ? 'pending' : null;
    const vtpApprovalStatus = isVt ? 'pending' : null;
    const isActiveOnRegister = isVt ? false : true;

    // ── Extract photo if uploaded ─────────────────────────────────────────────
    // Profile photo upload/storage is temporarily disabled for registration.
    // const profile_photo = req.file ? `/uploads/register/${req.file.filename}` : null;
    const profile_photo = null;
    console.log(vtStaff);

    // ── [FACE] Extract & validate face descriptor from photo ─────────────────
    // Required for VT and Headmaster roles (photo is mandatory for them anyway)
    let faceDescriptorEncrypted = null;
    if (false && req.file) { // Temporarily disabled: face descriptor enrollment.
      const absPhotoPath = path.join(__dirname, '../uploads/register', req.file.filename);
      let descriptor;
      try {
        descriptor = await extractDescriptorFromFile(absPhotoPath);
      } catch (faceErr) {
        console.error('Face extraction error:', faceErr.message);
        return res.status(500).json({
          status: false,
          message: 'Could not process the profile photo for face recognition. Please try again.',
        });
      }

      if (!descriptor) {
        // No face detected → block registration
        return res.status(400).json({
          status: false,
          message: 'No face detected in the profile photo. Please upload a clear photo with your face visible.',
        });
      }

      // Encrypt the 128D descriptor before storing
      faceDescriptorEncrypted = encryptDescriptor(descriptor);
    }

    // ── Create user ──────────────────────────────────────────────────────────
    const user = await User.create({
      name: finalName,
      email: finalEmail,
      phone: phone ? BigInt(phone) : null,
      password_hash,
      role_id: resolvedRoleId,
      vt_staff_id: vtStaff?.id || null,
      // organization_name:
      //   VT  → vtStaff.vtp_name  (the VTP organisation this VT belongs to, from vt_staff_details)
      //   VTP → name field (the provider's own org name)
      //   others → null
      organization_name: isVt
        ? (vtStaff?.vtp_name || null)
        : roleName === VTP_ROLE_NAME
          ? (name || null)
          : null,
      vtp_id: vtStaff?.vtp_id,
      udise_code: finalUdise || null,
      profile_photo: profile_photo,
      latitude: isVt ? registrationCoordinates.latitude : (latitude ? parseFloat(latitude) : null),
      longitude: isVt ? registrationCoordinates.longitude : (longitude ? parseFloat(longitude) : null),
      school_open_time: roleName === 'headmaster' ? school_open_time : null,
      school_close_time: roleName === 'headmaster' ? school_close_time : null,
      vt_approval_status: vtApprovalStatus,
      vtp_approval_status: vtpApprovalStatus,
      is_active: isActiveOnRegister,
      device_id_hash: isVt ? hashDeviceId(device_id) : null,
    });

    // ── [FACE] Store encrypted face descriptor ────────────────────────────────
    if (faceDescriptorEncrypted) {
      await pool.query(
        'UPDATE users SET face_descriptor = $1 WHERE id = $2',
        [faceDescriptorEncrypted, user.id]
      );
    }

    return res.status(201).json({
      status: true,
      message: isVt
        ? 'Registration submitted. Awaiting approval from your school Headmaster and VTP.'
        : 'Account created successfully.',
      data: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: roleName,
        profile_photo: user.profile_photo,
        face_enrolled: false,
        home_location: (user.latitude && user.longitude) ? {
          latitude: user.latitude,
          longitude: user.longitude
        } : null,
        school_hours: (user.school_open_time && user.school_close_time) ? {
          open_time: user.school_open_time,
          close_time: user.school_close_time
        } : null,
        vt_approval_status: user.vt_approval_status,
        vtp_approval_status: user.vtp_approval_status,
        vt_details: vtStaff ? {
          teacher_code: vtStaff.teacher_code,
          district: vtStaff.district_name,
          block: vtStaff.block_name,
          school: vtStaff.school_name,
          udise_code: vtStaff.udise_code,
          trade: vtStaff.trade,
          vtp_name: vtStaff.vtp_name,
          vtp_id: vtStaff?.vtp_id,
        } : null,
        created_at: user.created_at,
      },
    });
  } catch (error) {
    console.error('Register error:', error.message);
    return res.status(500).json({ status: 'error', message: 'Server error during registration.' });
  }
};

// ─── POST /api/auth/login ──────────────────────────────────────────────────────
// Unified login: always send { email, password, role_id } from Postman.
// The backend maps those fields to the correct credentials per role:
//
//   role_id (headmaster)   → email = teacher_code, password = mobile
//   role_id (deo)          → email = email,         password = mobile
//   role_id (vocational_teacher) → email = phone,   password = password
//   role_id (admin/super_admin)  → email = email,   password = password
// ─────────────────────────────────────────────────────────────────────────────
const login = async (req, res) => {
  const { role_id, email, password } = req.body;

  if (!role_id) {
    return res.status(400).json({ status: false, message: 'role_id is required.' });
  }
  if (!email || !password) {
    return res.status(400).json({ status: false, message: 'email and password are required.' });
  }

  try {
    // ── Resolve role name from role_id ────────────────────────────────────────
    const roleRow = await Role.findById(role_id);
    if (!roleRow) {
      return res.status(400).json({ status: false, message: 'Invalid role_id provided.' });
    }
    const roleName = roleRow.name;

    if (SSO_ONLY_ROLES.has(roleName)) {
      return res.status(403).json({
        status: false,
        code: 'SSO_REQUIRED',
        message: 'Please sign in through VSK SSO.',
      });
    }

    // ── Helper: build & store tokens ─────────────────────────────────────────
    const issueTokens = async (user) => {
      const permissions = await User.getEffectivePermissions(user.role_id, user.id);
      const payload = { id: user.id, email: user.email, role: user.role_name, role_id: user.role_id };
      const accessToken = generateAccessToken(payload);
      const refreshToken = generateRefreshToken(payload);
      await RefreshToken.create(user.id, refreshToken, getRefreshTokenExpiry());
      return { accessToken, refreshToken, permissions };
    };

    // ══════════════════════════════════════════════════════════════════════════
    // HEADMASTER  →  email = teacher_code, password = mobile
    // ══════════════════════════════════════════════════════════════════════════
    if (roleName === 'headmaster') {
      const teacher_code = email;        // mapped from email field
      const inputMobile = password;      // mapped from password field

      const headmaster = await Headmaster.findByTeacherCode(teacher_code);
      if (!headmaster || String(headmaster.mobile) !== String(inputMobile)) {
        return res.status(401).json({ status: false, message: 'Invalid teacher code or mobile number.' });
      }

      let user = await User.findByPhone(inputMobile);
      if (!user) {
        const defaultRole = await Role.findByName('headmaster');
        const password_hash = await bcrypt.hash(String(inputMobile), 12);
        const newUser = await User.create({
          name: headmaster.t_name || 'Headmaster',
          email: headmaster.email || `${teacher_code}@headmaster.local`,
          phone: inputMobile, password_hash,
          role_id: defaultRole ? defaultRole.id : null,
          udise_code: headmaster.udise_code, is_active: true,
        });
        user = await User.findById(newUser.id);
      }

      if (!user.is_active) {
        return res.status(403).json({ status: false, message: 'Your account has been deactivated. Contact administrator.' });
      }

      const { accessToken, refreshToken, permissions } = await issueTokens(user);
      return res.status(200).json({
        status: true,
        message: 'Headmaster login successful.',
        data: {
          user: {
            id: user.id, name: user.name, email: user.email,
            phone: user.phone, role: user.role_name, role_id: user.role_id,
            udise_code: user.udise_code, profile_photo: user.profile_photo,
            permissions,
          },
          headmaster_details: {
            teacher_code: headmaster.teacher_code,
            school_name: headmaster.school_name,
            block_name: headmaster.block_name,
            district_name: headmaster.district_name,
          },
          tokens: { access_token: accessToken, refresh_token: refreshToken },
        },
      });
    }

    // ══════════════════════════════════════════════════════════════════════════
    // DEO  →  email = email, password = mobile
    // ══════════════════════════════════════════════════════════════════════════
    if (roleName === 'deo') {
      const inputEmail = email;           // email field stays as email
      const inputMobile = password;       // mapped from password field

      const deo = await Deo.findByEmailAndMobile(inputEmail, inputMobile);
      if (!deo) {
        return res.status(401).json({ status: false, message: 'Invalid DEO email or mobile number.' });
      }

      let user = await User.findByPhone(inputMobile);
      if (!user) {
        const defaultRole = await Role.findByName('deo');
        const password_hash = await bcrypt.hash(String(inputMobile), 12);
        const newUser = await User.create({
          name: deo.deo_name || 'DEO', email: deo.email, phone: inputMobile,
          password_hash, role_id: defaultRole ? defaultRole.id : null, is_active: true,
        });
        user = await User.findById(newUser.id);
      }

      if (!user.is_active) {
        return res.status(403).json({ status: false, message: 'Your account has been deactivated. Contact administrator.' });
      }

      const { accessToken, refreshToken, permissions } = await issueTokens(user);
      return res.status(200).json({
        status: true,
        message: 'DEO login successful.',
        data: {
          user: {
            id: user.id, name: user.name, email: user.email,
            phone: user.phone, role: user.role_name, role_id: user.role_id,
            profile_photo: user.profile_photo, permissions,
          },
          deo_details: {
            district_cd: deo.district_cd, district_name: deo.district_name, designation: deo.designation,
          },
          tokens: { access_token: accessToken, refresh_token: refreshToken },
        },
      });
    }

    // ══════════════════════════════════════════════════════════════════════════
    // VOCATIONAL TEACHER  →  email = phone, password = password
    // ══════════════════════════════════════════════════════════════════════════
    if (roleName === 'vocational_teacher') {
      const inputPhone = email;            // mapped from email field (phone number)
      const { device_id } = req.body;

      const user = await User.findByPhone(inputPhone);
      if (!user) {
        return res.status(401).json({ status: false, message: 'Invalid credentials.' });
      }

      if (user.role_name !== 'vocational_teacher') {
        return res.status(403).json({ status: false, message: 'Role mismatch. Use the correct role_id for your account.' });
      }

      const isMatch = await bcrypt.compare(password, user.password_hash);
      if (!isMatch) return res.status(401).json({ status: false, message: 'Invalid credentials.' });
      const deviceCheck = await verifyVtDevice(user, device_id);
      if (deviceCheck.error) return res.status(400).json({ status: false, message: deviceCheck.error });
      if (deviceCheck.mismatch) return deviceMismatchResponse(res, deviceCheck.token);

      if (user.vt_approval_status === 'pending') {
        return res.status(403).json({ status: false, code: 'VT_PENDING_APPROVAL', message: 'Your registration is pending approval from your school Headmaster. Please wait.' });
      }
      if (user.vt_approval_status === 'rejected') {
        return res.status(403).json({ status: false, code: 'VT_REJECTED', message: 'Your registration was rejected by the Headmaster. Contact your school or administrator.' });
      }
      if (!user.is_active) {
        return res.status(403).json({ status: false, message: 'Your account has been deactivated. Contact administrator.' });
      }

      const { accessToken, refreshToken, permissions } = await issueTokens(user);
      return res.status(200).json({
        status: true,
        message: 'Login successful.',
        data: {
          user: {
            id: user.id, name: user.name, email: user.email,
            phone: user.phone, role: user.role_name, role_id: user.role_id,
            udise_code: user.udise_code, profile_photo: user.profile_photo,
            vt_approval_status: user.vt_approval_status,
            permissions,
          },
          tokens: { access_token: accessToken, refresh_token: refreshToken },
        },
      });
    }

    // ══════════════════════════════════════════════════════════════════════════
    // VTP (vocational_teacher_provider)  →  vtp.email = username, vtp.mobile = password
    // VTP master credentials are authoritative; provision an isolated users row for tokens.
    // ══════════════════════════════════════════════════════════════════════════
    if (roleName === 'vocational_teacher_provider') {
      const inputEmail = String(email).trim();
      const vtpRecord = await Vtp.findByEmail(inputEmail);
      if (!vtpRecord) {
        return res.status(401).json({ status: false, message: 'Invalid VTP email or mobile number.' });
      }

      if (vtpRecord.status !== 'active') {
        return res.status(403).json({ status: false, message: 'Your VTP account is inactive. Contact administrator.' });
      }

      if (String(password).trim() !== String(vtpRecord.mobile).trim()) {
        return res.status(401).json({ status: false, message: 'Invalid VTP email or mobile number.' });
      }

      const vtpRole = await Role.findByName(VTP_ROLE_NAME);
      if (!vtpRole || String(vtpRole.id) !== String(role_id)) {
        return res.status(500).json({ status: false, message: 'VTP portal role is not configured correctly.' });
      }

      // users.email and users.phone are globally unique. Use an isolated,
      // deterministic VTP identity when an SSO account already owns either one.
      const emailUser = await User.findByEmail(vtpRecord.email);
      const phoneUser = await User.findByPhone(String(vtpRecord.mobile));
      const existingUsers = [emailUser, phoneUser].filter(Boolean);
      const vtpUser = existingUsers.find((candidate) =>
        String(candidate.role_id) === String(vtpRole.id)
        && String(candidate.vtp_id || '').trim() === String(vtpRecord.vtp_id || '').trim()
      );

      let user = vtpUser || null;
      if (!user) {
        const accountKey = crypto.createHash('sha256')
          .update(`vtp:${vtpRecord.id}`)
          .digest('hex')
          .slice(0, 24);
        const internalEmail = `vtp-login-${accountKey}@identity.local`;
        user = await User.findByEmail(internalEmail);

        if (user && (String(user.role_id) !== String(vtpRole.id)
          || String(user.vtp_id || '').trim() !== String(vtpRecord.vtp_id || '').trim())) {
          return res.status(409).json({ status: false, message: 'VTP account identity conflict. Contact administrator.' });
        }

        if (!user) {
          const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
          try {
            const createdUser = await User.create({
              name: vtpRecord.vc_name || vtpRecord.vtp_name || 'VTP',
              email: internalEmail,
              phone: null,
              password_hash: passwordHash,
              role_id: vtpRole.id,
              organization_name: vtpRecord.vtp_name,
              vtp_id: vtpRecord.vtp_id,
              is_active: true,
            });
            user = await User.findById(createdUser.id);
          } catch (createError) {
            // Concurrent first login: reuse the deterministic VTP identity only.
            user = await User.findByEmail(internalEmail);
            if (!user) throw createError;
            if (String(user.role_id) !== String(vtpRole.id)
              || String(user.vtp_id || '').trim() !== String(vtpRecord.vtp_id || '').trim()) {
              return res.status(409).json({ status: false, message: 'VTP account identity conflict. Contact administrator.' });
            }
          }
        }
      }

      if (!user?.is_active) {
        return res.status(403).json({ status: false, message: 'Your account has been deactivated. Contact administrator.' });
      }

      // Keep VTP scope current when organization metadata changes in the master table.
      await pool.query(`
        UPDATE users
        SET name = $1, organization_name = $2, vtp_id = $3, updated_at = NOW()
        WHERE id = $4 AND role_id = $5
      `, [vtpRecord.vc_name || vtpRecord.vtp_name || 'VTP', vtpRecord.vtp_name, vtpRecord.vtp_id, user.id, vtpRole.id]);
      user = await User.findById(user.id);

      const { accessToken, refreshToken, permissions } = await issueTokens(user);
      return res.status(200).json({
        status: true,
        message: 'VTP login successful.',
        data: {
          user: {
            id: user.id, name: user.name, email: vtpRecord.email,
            phone: String(vtpRecord.mobile), role: 'vtp', role_id: user.role_id,
            profile_photo: user.profile_photo, permissions,
          },
          vtp_details: {
            vtp_name: vtpRecord.vtp_name,
            coordinator_name: vtpRecord.vc_name,
            vtp_id: vtpRecord.vtp_id,
          },
          tokens: { access_token: accessToken, refresh_token: refreshToken },
        },
      });
    }

    // ADMIN / SUPER_ADMIN / OTHER  →  email = email, password = password
    // ══════════════════════════════════════════════════════════════════════════
    let user = await User.findByEmail(email);
    if (!user) {
      return res.status(401).json({ status: false, message: 'Invalid credentials.' });
    }

    // Ensure user actually belongs to the requested role
    if (String(user.role_id) !== String(role_id)) {
      return res.status(403).json({ status: false, message: 'Role mismatch. Use the correct role_id for your account.' });
    }

    if (!user.is_active) {
      return res.status(403).json({ status: false, message: 'Your account has been deactivated. Contact administrator.' });
    }

    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({ status: false, message: 'Invalid credentials.' });
    }

    const { accessToken, refreshToken, permissions } = await issueTokens(user);
    return res.status(200).json({
      status: true,
      message: 'Login successful.',
      data: {
        user: {
          id: user.id, name: user.name, email: user.email,
          phone: user.phone, role: user.role_name, role_id: user.role_id,
          udise_code: user.udise_code, profile_photo: user.profile_photo,
          vt_approval_status: user.vt_approval_status,
          permissions,
        },
        tokens: { access_token: accessToken, refresh_token: refreshToken },
      },
    });

  } catch (error) {
    console.error('Login error:', error.message);
    return res.status(500).json({ status: false, message: 'Server error during login.' });
  }
};

// ─── POST /api/auth/refresh-token ────────────────────────────────────────────
// Exchange a single-use IdP authorization code and create a local portal session.
const loginSso = async (req, res) => {
  const code = String(req.body?.code || '').trim();
  const clientId = String(process.env.VSK_SSO_CLIENT_ID || '').trim();
  const apiUrl = String(process.env.VSK_SSO_API_URL || '').trim().replace(/\/+$/, '');

  if (!code) return res.status(400).json({ status: false, message: 'SSO authorization code is required.' });
  if (!clientId || !apiUrl) {
    return res.status(503).json({ status: false, code: 'SSO_NOT_CONFIGURED', message: 'SSO is not configured for this environment.' });
  }

  try {
    const exchangeResponse = await axios.post(`${apiUrl}/auth/sso/exchange`, {
      client_id: clientId,
      code,
    }, {
      timeout: 10000,
      headers: { 'X-Forwarded-For': req.ip || req.socket?.remoteAddress || '' },
    });

    const exchange = exchangeResponse.data || {};
    const resolved = await resolveSsoIdentity(exchange);
    const sessionData = await createSsoPortalSession(resolved);

    return res.status(200).json({
      status: true,
      message: 'SSO login successful.',
      data: sessionData,
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ status: false, code: error.code, message: error.message });
    }
    if (error.response) {
      const statusCode = [400, 401, 403].includes(error.response.status) ? error.response.status : 502;
      const idpMessage = error.response.data?.error || error.response.data?.message;
      return res.status(statusCode).json({
        status: false,
        code: error.response.data?.error_code || 'SSO_EXCHANGE_FAILED',
        message: statusCode === 502 ? 'The identity provider could not complete sign-in.' : (idpMessage || 'SSO sign-in was not accepted.'),
      });
    }
    console.error('SSO login error:', error.message);
    return res.status(502).json({ status: false, code: 'SSO_EXCHANGE_FAILED', message: 'The identity provider could not complete sign-in.' });
  }
};

// Verify portal credentials against the VSK IdP and issue this portal's session.
const loginSsoCredentials = async (req, res) => {
  const roleId = req.body?.role_id;
  const identifier = String(req.body?.identifier || '').trim();
  const password = String(req.body?.password || '');
  const clientId = String(process.env.VSK_SSO_CLIENT_ID || '').trim();
  const apiUrl = String(process.env.VSK_SSO_API_URL || '').trim().replace(/\/+$/, '');

  if (!roleId || !identifier || !password) {
    return res.status(400).json({ status: false, message: 'Role, username/teacher code, and password are required.' });
  }
  if (!clientId || !apiUrl) {
    return res.status(503).json({ status: false, code: 'SSO_NOT_CONFIGURED', message: 'SSO is not configured for this environment.' });
  }

  try {
    const role = await Role.findById(roleId);
    if (!role || !role.is_active || !SSO_ONLY_ROLES.has(role.name)) {
      return res.status(403).json({ status: false, code: 'SSO_ROLE_NOT_ALLOWED', message: 'This role cannot sign in through VSK SSO.' });
    }

    const idpPayload = {
      password,
      client_id: clientId,
      [role.name === 'headmaster' ? 'teacher_code' : 'username']: identifier,
    };
    const loginResponse = await axios.post(`${apiUrl}/auth/login`, idpPayload, {
      timeout: 10000,
      headers: { 'X-Forwarded-For': req.ip || req.socket?.remoteAddress || '' },
    });

    const idpResult = loginResponse.data || {};
    const resolved = await resolveSsoIdentityForRole(idpResult, role.name, identifier);
    const sessionData = await createSsoPortalSession(resolved, idpResult.sso_bind_code);

    return res.status(200).json({
      status: true,
      message: 'VSK SSO login successful.',
      data: sessionData,
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ status: false, code: error.code, message: error.message });
    }
    if (error.response) {
      const statusCode = [400, 401, 403, 429].includes(error.response.status) ? error.response.status : 502;
      const idpMessage = error.response.data?.error || error.response.data?.message;
      return res.status(statusCode).json({
        status: false,
        code: error.response.data?.error_code || 'SSO_LOGIN_FAILED',
        message: statusCode === 502 ? 'The identity provider could not complete sign-in.' : (idpMessage || 'VSK SSO credentials were not accepted.'),
      });
    }
    console.error('VSK SSO credential login failed:', error.code || error.message);
    return res.status(502).json({ status: false, code: 'SSO_LOGIN_UNAVAILABLE', message: 'The identity provider is unavailable. Please try again later.' });
  }
};

const refreshToken = async (req, res) => {
  const { refresh_token } = req.body;

  if (!refresh_token) {
    return res.status(400).json({ status: false, message: 'Refresh token is required.' });
  }

  try {
    const decoded = verifyRefreshToken(refresh_token);

    if (SSO_ONLY_ROLES.has(decoded.role) && decoded.auth_method !== 'sso') {
      await RefreshToken.delete(refresh_token);
      return res.status(401).json({ status: 'error', code: 'SSO_REQUIRED', message: 'Please sign in through VSK SSO.' });
    }

    // Check token is valid + non-expired via model
    const storedToken = await RefreshToken.findValid(refresh_token, decoded.id);
    if (!storedToken) {
      return res.status(401).json({
        status: false,
        message: 'Invalid or expired refresh token. Please login again.',
      });
    }

    // Rotate — delete old, issue new
    await RefreshToken.delete(refresh_token);

    const tokenPayload = {
      id: decoded.id,
      email: decoded.email,
      role: decoded.role,
      role_id: decoded.role_id,
      ...(decoded.auth_method ? { auth_method: decoded.auth_method } : {}),
    };

    const newAccessToken = generateAccessToken(tokenPayload);
    const newRefreshToken = generateRefreshToken(tokenPayload);
    const expiresAt = getRefreshTokenExpiry();

    await RefreshToken.create(decoded.id, newRefreshToken, expiresAt);

    return res.status(200).json({
      status: 'success',
      data: {
        access_token: newAccessToken,
        refresh_token: newRefreshToken,
      },
    });
  } catch (error) {
    return res.status(401).json({ status: 'error', message: 'Invalid refresh token.' });
  }
};

// ─── POST /api/auth/logout ────────────────────────────────────────────────────
const logout = async (req, res) => {
  const { refresh_token } = req.body;

  if (refresh_token) {
    await RefreshToken.delete(refresh_token);
  }

  return res.status(200).json({ status: 'success', message: 'Logged out successfully.' });
};

// ─── GET /api/auth/me ─────────────────────────────────────────────────────────
const getMe = async (req, res) => {
  try {
    // If not provided in body/query, default to the currently authenticated user and today's date
    const { userId, date } = req.body;
    let processedDate = date || new Date().toISOString().split('T')[0];

    // Normalize date if it comes in DD-MM-YYYY or DD/MM/YYYY format
    if (processedDate && processedDate.match(/^\d{2}-\d{2}-\d{4}$/)) {
      const [day, month, year] = processedDate.split('-');
      processedDate = `${year}-${month}-${day}`;
    } else if (processedDate && processedDate.match(/^\d{2}\/\d{2}\/\d{4}$/)) {
      const [day, month, year] = processedDate.split('/');
      processedDate = `${year}-${month}-${day}`;
    }

    let attendanceData = {
      check_in: null,
      check_out: null,
      status: 'absent' // Defaults to absent if no record is found
    };

    let attendanceRecord = await Attendance.findByUserAndDate(userId, processedDate);
    if (attendanceRecord?.status === 'on_leave'
      && !attendanceRecord.check_in_time
      && !attendanceRecord.check_out_time) {
      const approvedCancellation = await pool.query(`
        SELECT 1
        FROM leave_cancellation_requests lcr
        JOIN leave_requests l ON l.id = lcr.leave_request_id
        WHERE lcr.user_id = $1 AND lcr.cancel_date = $2::date
          AND lcr.status = 'approved' AND l.user_id = $1
        LIMIT 1
      `, [userId, processedDate]);
      if (approvedCancellation.rows.length) attendanceRecord = null;
    }

    let isPresentOrOther = false;
    if (attendanceRecord && attendanceRecord.status !== 'absent') {
      isPresentOrOther = true;
      attendanceData = {
        check_in: toIST(attendanceRecord.check_in_time),
        check_out: toIST(attendanceRecord.check_out_time),
        status: attendanceRecord.status
      };
    }

    if (!isPresentOrOther) {
      // Check for Leave
      const leaveRes = await pool.query(`
        SELECT l.id FROM leave_requests l
        WHERE l.user_id = $1 AND l.leave_approved = TRUE
          AND l.from_date <= $2 AND l.to_date >= $2
          AND NOT EXISTS (
            SELECT 1 FROM leave_cancellation_requests lcr
            WHERE lcr.leave_request_id = l.id
              AND lcr.cancel_date = $2::date
              AND lcr.status = 'approved'
          )
      `, [userId, processedDate]);

      if (leaveRes.rows.length > 0) {
        attendanceData.status = 'on_leave';
      } else {
        // Check for OnDuty
        const odRes = await pool.query(`
          SELECT id FROM od_requests 
          WHERE user_id = $1 AND od_approved = TRUE AND from_date <= $2 AND to_date >= $2
        `, [userId, processedDate]);

        if (odRes.rows.length > 0) {
          attendanceData.status = 'onduty';
        } else {
          // Check for Gov Holiday
          const [yearStr, monthStr, dayStr] = processedDate.split('-');
          const yearHol = parseInt(yearStr, 10);
          const dateObjForHol = new Date(yearHol, parseInt(monthStr, 10) - 1, parseInt(dayStr, 10));
          const govHolidays = await Report._getGovHolidays(yearHol);

          if (govHolidays.has(processedDate)) {
            attendanceData.status = 'gov holiday';
          } else {
            // Check for School-Declared Holiday
          const userUdiseRes = await pool.query(
              `SELECT udise_code FROM users WHERE id = $1`,
              [Number(userId)]
            );
            const userUdise = userUdiseRes.rows[0]?.udise_code;
            let isSchoolHoliday = false;
            if (userUdise) {
              const schoolHolRes = await pool.query(
                `SELECT 1 FROM school_generated_holidays
                 WHERE udise_code = $1 AND generated_holiday_date = $2 LIMIT 1`,
                [String(userUdise), processedDate]
              );
              isSchoolHoliday = schoolHolRes.rows.length > 0;
            }
            if (isSchoolHoliday) {
              attendanceData.status = 'school holiday';
            } else if (dateObjForHol.getDay() === 0) {
              attendanceData.status = 'holiday'; // Sunday
            } else if (attendanceRecord) {
              attendanceData.status = 'absent';
              attendanceData.check_in = toIST(attendanceRecord.check_in_time);
              attendanceData.check_out = toIST(attendanceRecord.check_out_time);
            }
          }
        }
      }
    }

    // ── Monthly summary for the month of the requested date ──────────────────
    const dateObj = processedDate ? new Date(processedDate) : new Date();
    const year = dateObj.getFullYear();
    const month = dateObj.getMonth() + 1; // getMonth() is 0-indexed

    const summaryRows = await Attendance.getMonthlySummary(userId, year, month);

    // Build a summary object keyed by status
    const monthlySummary = { present: 0, absent: 0, late: 0, half_day: 0, on_leave: 0 };
    for (const row of summaryRows) {
      if (row.status in monthlySummary) {
        monthlySummary[row.status] = parseInt(row.count, 10);
      }
    }

    const vtProfile = await Attendance.findByUserId(userId);

    return res.status(200).json({
      status: true,
      data: {
        check_in: attendanceData.check_in,
        check_out: attendanceData.check_out,
        status: attendanceData.status,
        date_requested: processedDate,
        monthly_summary: {
          month: `${year}-${String(month).padStart(2, '0')}`,
          present: monthlySummary.present,
          absent: monthlySummary.absent,
          late: monthlySummary.late,
          half_day: monthlySummary.half_day,
          on_leave: monthlySummary.on_leave,
        },
        vt_profile: vtProfile
      }
    });
  } catch (error) {
    console.error('getMe error:', error.message);
    return res.status(500).json({ status: false, message: 'Server error while fetching user profile and VT records.' });
  }
};

// ─── POST /api/auth/login/vt ──────────────────────────────────────────────────
// Dedicated VT login: mobile number or teacher code + password.
const loginVT = async (req, res) => {
  try {
    const { phone, teacher_code, identifier, password, device_id } = req.body;
    const loginIdentifier = String(identifier || teacher_code || phone || '').trim();

    if (!loginIdentifier || !password) {
      return res.status(400).json({ status: false, message: 'Mobile number/teacher code and password are required.' });
    }

    const user = await User.findVtByLoginIdentifier(loginIdentifier);
    if (!user) {
      return res.status(401).json({ status: false, message: 'Invalid credentials.' });
    }

    // Role guard
    if (user.role_name !== 'vocational_teacher') {
      return res.status(403).json({ status: false, message: 'This endpoint is for Vocational Teachers only.' });
    }

    // Credentials must be verified before exposing any device mismatch action.
    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) return res.status(401).json({ status: false, message: 'Invalid credentials.' });

    const deviceCheck = await verifyVtDevice(user, device_id);
    if (deviceCheck.error) return res.status(400).json({ status: false, message: deviceCheck.error });
    if (deviceCheck.mismatch) return deviceMismatchResponse(res, deviceCheck.token);

    let vtpMobile = null;
    if (user.vtp_id) {
      const vtpData = await Vtp.findByVTPID(user.vtp_id);
      if (vtpData) {
        vtpMobile = vtpData.mobile;
      }
    }

    if (user.vt_approval_status === 'pending' && user.vtp_approval_status === 'pending') {
      return res.status(403).json({
        status: false,
        hm_approval: user.vt_approval_status,
        vtp_approval: user.vtp_approval_status,
        vtp_mobile: vtpMobile,
        code: 'PENDING_APPROVAL OF HM (Head Master) and VTP',
        message: 'Your registration is pending approval from your school Headmaster and VTP. Please wait.',
      });
    }

    if (user.vt_approval_status === 'rejected' && user.vtp_approval_status === 'rejected') {
      return res.status(403).json({
        status: false,
        hm_approval: user.vt_approval_status,
        vtp_approval: user.vtp_approval_status,
        vtp_mobile: vtpMobile,
        code: 'REJECTED',
        message: 'Your registration was rejected by the Headmaster and VTP. Contact your school or administrator.',
      });
    }

    // ── VT approval gate (Principal/HM layer) ──────────────────────────────────
    if (user.vt_approval_status === 'pending') {
      return res.status(403).json({
        status: false,
        hm_approval: user.vt_approval_status,
        vtp_approval: user.vtp_approval_status,
        vtp_mobile: vtpMobile,
        code: 'HM_PENDING_APPROVAL',
        message: 'Your registration is pending approval from your school Headmaster. Please wait.',
      });
    }

    if (user.vt_approval_status === 'rejected') {
      return res.status(403).json({
        status: false,
        hm_approval: user.vt_approval_status,
        vtp_approval: user.vtp_approval_status,
        vtp_mobile: vtpMobile,
        code: 'HM_REJECTED',
        message: 'Your registration was rejected by the Headmaster. Contact your school or administrator.',
      });
    }
    // ── VTP approval gate (second layer) ──────────────────────────────────────
    if (user.vtp_approval_status === 'pending') {
      return res.status(403).json({
        status: false,
        hm_approval: user.vt_approval_status,
        vtp_approval: user.vtp_approval_status,
        vtp_mobile: vtpMobile,
        code: 'VTP_PENDING_APPROVAL',
        message: 'Your registration is pending approval from your VTP. Please wait.',
      });
    }

    if (user.vtp_approval_status === 'rejected') {
      return res.status(403).json({
        status: false,
        hm_approval: user.vt_approval_status,
        vtp_approval: user.vtp_approval_status,
        vtp_mobile: vtpMobile,
        code: 'VTP_REJECTED',
        message: 'Your registration was rejected by your VTP. Contact your VTP or administrator.',
      });
    }


    if (!user.is_active) {
      return res.status(403).json({ status: false, message: 'Your account has been deactivated. Contact administrator.' });
    }

    const permissions = await User.getEffectivePermissions(user.role_id, user.id);

    const tokenPayload = {
      id: user.id,
      email: user.email,
      role: user.role_name,
      role_id: user.role_id,
    };

    const accessToken = generateAccessToken(tokenPayload);
    const refreshToken = generateRefreshToken(tokenPayload);
    const expiresAt = getRefreshTokenExpiry();
    await RefreshToken.create(user.id, refreshToken, expiresAt);

    return res.status(200).json({
      status: true,
      message: 'Login successful.',
      data: {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          phone: user.phone,
          teacher_code: user.teacher_code,
          role: user.role_name,
          udise_code: user.udise_code,
          profile_photo: user.profile_photo,
          vt_approval_status: user.vt_approval_status,
          vtp_approval_status: user.vtp_approval_status,
          vtp_mobile: vtpMobile,
          permissions,
        },
        tokens: {
          access_token: accessToken,
          refresh_token: refreshToken,
        },
      },
    });
  } catch (err) {
    console.error('VT login error:', err.message);
    return res.status(500).json({ status: false, message: 'Server error during VT login.' });
  }
};

// ─── GET /api/auth/roles ──────────────────────────────────────────────────────
const getRoles = async (req, res) => {
  try {
    const roles = await Role.findAll();
    return res.status(200).json({ status: true, data: roles });
  } catch (error) {
    console.error('getRoles error:', error.message);
    return res.status(500).json({ status: false, message: 'Server error while fetching roles.' });
  }
};

module.exports = { register, validateRegistrationLocation, login, loginSso, loginSsoCredentials, loginVT, refreshToken, logout, getMe, getRoles };

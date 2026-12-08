import { NextRequest, NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { checkRateLimit, rateLimitResponse } from '@/lib/rateLimit';
import {
    VRC_API_BASE,
    buildVrcHeaders,
    getInstanceCatalog,
    mergeProfileFields,
    parseInstanceExtras,
    pickUserImageUrl,
} from '@/lib/vrcApi';

export const dynamic = 'force-dynamic';

type VrcFriendApi = {
    id: string;
    displayName: string;
    status?: string;
    statusDescription?: string;
    userIcon?: string;
    iconUrl?: string;
    imageUrl?: string;
    profilePicOverride?: string;
    profilePicOverrideThumbnail?: string;
    currentAvatarThumbnailImageUrl?: string;
    currentAvatarImageUrl?: string;
    location: string;
};

type VrcFavoriteApi = {
    favoriteId: string;
    tags?: string[];
};

type VrcUserApi = {
    id: string;
    displayName: string;
    statusDescription?: string;
    userIcon?: string;
    iconUrl?: string;
    imageUrl?: string;
    profilePicOverride?: string;
    profilePicOverrideThumbnail?: string;
    currentAvatarThumbnailImageUrl?: string;
    currentAvatarImageUrl?: string;
    last_login?: string;
    last_activity?: string;
};

type VrcWorldApi = {
    name?: string;
    thumbnailImageUrl?: string;
    description?: string;
};

type VrcGroupApi = {
    name?: string;
};

type VrcInstanceApi = {
    occupancy?: number;
    n_users?: number;
    userCount?: number;
    capacity?: number;
    displayName?: string;
    description?: string;
    categoryName?: string;
    vibeNames?: string[];
    languages?: string[];
};

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

const parseFriendArray = (value: unknown): VrcFriendApi[] => {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is VrcFriendApi =>
        isObject(item) && typeof item.id === 'string' && typeof item.displayName === 'string' && typeof item.location === 'string'
    );
};

const parseFavoriteArray = (value: unknown): VrcFavoriteApi[] => {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is VrcFavoriteApi =>
        isObject(item) && typeof item.favoriteId === 'string'
    );
};

const parseUser = (value: unknown): VrcUserApi | null => {
    if (!isObject(value)) return null;
    if (typeof value.id !== 'string' || typeof value.displayName !== 'string') return null;
    return value as VrcUserApi;
};

const parseWorld = (value: unknown): VrcWorldApi | null =>
    isObject(value) ? (value as VrcWorldApi) : null;

const parseGroup = (value: unknown): VrcGroupApi | null => {
    if (!isObject(value) || typeof value.name !== 'string') return null;
    return value as VrcGroupApi;
};

// Server-side in-memory caches (survive across requests, reset on server restart)
const serverGroupCache = new Map<string, { name: string; cachedAt: number }>();
const serverWorldCache = new Map<string, { name: string; thumbnailImageUrl?: string; description?: string; cachedAt: number }>();
const serverUserIconCache = new Map<string, { icon: string; cachedAt: number }>();
const SERVER_CACHE_TTL = 24 * 60 * 60 * 1000;

export async function GET(req: NextRequest) {
    // Rate limiting check
    const rateCheck = checkRateLimit(req, 'friends');
    if (rateCheck.limited) {
        return rateLimitResponse(rateCheck.resetIn);
    }

    const cookieStore = await cookies();
    const headers = buildVrcHeaders(
        cookieStore.get('auth')?.value,
        cookieStore.get('twoFactorAuth')?.value
    );

    if (!headers) {
        console.log('[FriendsAPI] Not authenticated. No auth cookie present.');
        return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    }


    try {
        // Fetch ALL Online Friends with pagination
        let allFriends: VrcFriendApi[] = [];
        let friendOffset = 0;
        let friendsHasMore = true;

        console.log('[FriendsAPI] Starting to fetch all online friends...');

        while (friendsHasMore) {
            try {
                const res = await fetch(`${VRC_API_BASE}/auth/user/friends?offline=false&n=100&offset=${friendOffset}`, {
                    method: 'GET',
                    headers
                });

                if (!res.ok) {
                    console.error('Fetch Friends Error:', res.status);
                    friendsHasMore = false;
                    // If first request fails seriously, return error, but if we have data, continue
                    if (allFriends.length === 0) {
                        return NextResponse.json({ error: 'Failed to fetch friends' }, { status: res.status });
                    }
                    break;
                }

                const pageFriends = parseFriendArray(await res.json());
                if (pageFriends.length > 0) {
                    allFriends = allFriends.concat(pageFriends);
                    if (pageFriends.length < 100) {
                        friendsHasMore = false; // Less than 100 means end of list
                    } else {
                        friendOffset += 100; // Next page
                    }
                } else {
                    friendsHasMore = false;
                }
            } catch (error: unknown) {
                console.error('Error fetching friends page', error);
                friendsHasMore = false;
                if (allFriends.length === 0) return NextResponse.json({ error: 'Internal Error' }, { status: 500 });
            }
        }

        const friends = allFriends;
        console.log(`[FriendsAPI] Total online friends fetched: ${friends.length}`);


        // Fetch ALL Favorites to filter (pagination loop)
        // Also store favorite group info for sorting
        const favoriteIds = new Set<string>();
        const favoriteGroups = new Map<string, string>(); // userId -> group (e.g., "group_0")
        let offset = 0;
        let hasMore = true;

        while (hasMore) {
            try {
                const favRes = await fetch(`${VRC_API_BASE}/favorites?type=friend&n=100&offset=${offset}`, { headers });
                if (favRes.ok) {
                    const favs = parseFavoriteArray(await favRes.json());
                    if (favs.length > 0) {
                        favs.forEach((fav) => {
                            favoriteIds.add(fav.favoriteId);
                            // Extract favorite group from tags (e.g., ["group_0"])
                            if (fav.tags && Array.isArray(fav.tags) && fav.tags.length > 0) {
                                favoriteGroups.set(fav.favoriteId, fav.tags[0]);
                            }
                        });
                        if (favs.length < 100) {
                            hasMore = false; // End of list
                        } else {
                            offset += 100; // Next page
                        }
                    } else {
                        hasMore = false;
                    }
                } else {
                    console.error(`[FriendsAPI] Failed to fetch favorites offset=${offset}`, favRes.status);
                    hasMore = false;
                }
            } catch (error: unknown) {
                console.error('[FriendsAPI] Error fetching favorites', error);
                hasMore = false;
            }
        }

        console.log(`[FriendsAPI] Total favorites loaded: ${favoriteIds.size}. Filtering ${friends.length} online friends.`);

        // Split friends into favorites and non-favorites
        // For non-favorites, only include those with visible locations (not private/offline)
        const activeFavoriteFriends = friends.filter((f) => favoriteIds.has(f.id));
        const activeNonFavoriteFriends = friends.filter((f) => {
            if (favoriteIds.has(f.id)) return false;  // Already in favorites
            if (!f.location || f.location === 'offline' || f.location === 'private') return false;
            return true;  // Has visible location
        });
        
        // Combine all friends that need processing
        const allActiveFriends = [...activeFavoriteFriends, ...activeNonFavoriteFriends];

        // Batch size for API requests
        const BATCH_SIZE = 10;

        // Fetch offline favorite friends
        const offlineFavoriteIds = new Set<string>();
        favoriteIds.forEach(id => {
            if (!friends.some((f) => f.id === id)) {
                offlineFavoriteIds.add(id);
            }
        });

        // Fetch offline favorites info in batches
        const offlineFavoriteFriends: VrcUserApi[] = [];
        const offlineFavoriteIdList = Array.from(offlineFavoriteIds);
        
        if (offlineFavoriteIdList.length > 0) {
            console.log(`[FriendsAPI] Fetching info for ${offlineFavoriteIdList.length} offline favorite friends`);
            
            for (let i = 0; i < offlineFavoriteIdList.length; i += BATCH_SIZE) {
                const batch = offlineFavoriteIdList.slice(i, i + BATCH_SIZE);
                await Promise.all(batch.map(async (userId) => {
                    try {
                        const userRes = await fetch(`${VRC_API_BASE}/users/${userId}`, { headers });
                        if (userRes.ok) {
                            const userData = parseUser(await userRes.json());
                            if (userData) {
                                let icon = pickUserImageUrl(userData);
                                if (!icon) {
                                    const cachedIcon = serverUserIconCache.get(userId);
                                    if (cachedIcon && (Date.now() - cachedIcon.cachedAt) < SERVER_CACHE_TTL) {
                                        icon = cachedIcon.icon;
                                    } else {
                                        try {
                                            const profileRes = await fetch(`${VRC_API_BASE}/profile/${userId}`, { headers });
                                            if (profileRes.ok) {
                                                icon = mergeProfileFields(userData, await profileRes.json()).icon;
                                            }
                                        } catch {
                                            console.error(`Failed to fetch profile for offline favorite ${userId}`);
                                        }
                                    }
                                }
                                if (icon) {
                                    serverUserIconCache.set(userId, { icon, cachedAt: Date.now() });
                                    offlineFavoriteFriends.push({ ...userData, iconUrl: icon });
                                } else {
                                    offlineFavoriteFriends.push(userData);
                                }
                            }
                        }
                    } catch {
                        console.error(`Failed to fetch offline favorite ${userId}`);
                    }
                }));

                if (i + BATCH_SIZE < offlineFavoriteIdList.length) {
                    await new Promise(r => setTimeout(r, 100));
                }
            }
        }

        // Create a map of all friends for quick lookup (for instance owner names)
        const allFriendsMap = new Map<string, string>();
        friends.forEach((f) => allFriendsMap.set(f.id, f.displayName));

        // Helper function to parse instance info
        const parseLocation = (location: string) => {
            if (!location || location === 'offline' || location === 'private') {
                return { instanceType: 'Private', ownerId: null, groupId: null };
            }
            const parts = location.split(':');
            if (parts.length < 2) return { instanceType: 'Public', ownerId: null, groupId: null };
            
            const raw = parts[1];
            let instanceType = 'Public';
            let ownerId: string | null = null;
            let groupId: string | null = null;
            
            // Extract owner ID
            const usrMatch = raw.match(/\((usr_[^)]+)\)/);
            if (usrMatch) ownerId = usrMatch[1];
            
            // Extract group ID
            const grpMatch = raw.match(/~group\((grp_[^)]+)\)/);
            if (grpMatch) groupId = grpMatch[1];
            
            // Determine instance type
            if (raw.includes('~group(')) {
                if (raw.includes('groupAccessType(public)')) instanceType = 'Group Public';
                else if (raw.includes('groupAccessType(plus)')) instanceType = 'Group+';
                else if (raw.includes('groupAccessType(members)')) instanceType = 'Group';
                else instanceType = 'Group';
            } else if (raw.includes('~private(')) {
                instanceType = raw.includes('~canRequestInvite') ? 'Invite+' : 'Invite';
            } else if (raw.includes('~friends(')) {
                instanceType = 'Friends';
            } else if (raw.includes('~hidden(')) {
                instanceType = 'Friends+';
            }
            
            return { instanceType, ownerId, groupId };
        };

        // Extract unique world IDs and group IDs from all active friends
        const worldIds = new Set<string>();
        const groupIds = new Set<string>();
        allActiveFriends.forEach((f) => {
            if (typeof f.location === 'string' && f.location.startsWith('wrld_')) {
                const wid = f.location.split(':')[0];
                worldIds.add(wid);
                
                // Extract group ID if present
                const grpMatch = f.location.match(/~group\((grp_[^)]+)\)/);
                if (grpMatch) groupIds.add(grpMatch[1]);
            }
        });

        // --- FETCH GROUPS FIRST (highest priority, fewest requests) ---
        const groupMap = new Map<string, VrcGroupApi>();
        const groupIdList = Array.from(groupIds);
        const uncachedGroupIds: string[] = [];
        const now = Date.now();

        for (const gid of groupIdList) {
            const cached = serverGroupCache.get(gid);
            if (cached && (now - cached.cachedAt) < SERVER_CACHE_TTL) {
                groupMap.set(gid, { name: cached.name });
            } else {
                uncachedGroupIds.push(gid);
            }
        }
        
        console.log(`[FriendsAPI] Groups: ${groupIdList.length} total, ${groupIdList.length - uncachedGroupIds.length} cached, ${uncachedGroupIds.length} to fetch`);

        for (let gi = 0; gi < uncachedGroupIds.length; gi++) {
            const gid = uncachedGroupIds[gi];
            if (gi > 0) {
                await new Promise(r => setTimeout(r, 500));
            }
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    const gRes = await fetch(`${VRC_API_BASE}/groups/${gid}`, { headers });
                    if (gRes.ok) {
                        const gData = parseGroup(await gRes.json());
                        if (gData && gData.name) {
                            groupMap.set(gid, gData);
                            serverGroupCache.set(gid, { name: gData.name, cachedAt: Date.now() });
                        } else {
                            console.warn(`[FriendsAPI] Group ${gid}: response parsed but name missing`);
                        }
                        break;
                    }
                    console.warn(`[FriendsAPI] Group ${gid}: HTTP ${gRes.status}`);
                    if (gRes.status === 429 && attempt === 0) {
                        await new Promise(r => setTimeout(r, 3000));
                        continue;
                    }
                    break;
                } catch (err) {
                    console.error(`[FriendsAPI] Failed to fetch group ${gid}:`, err);
                    break;
                }
            }
        }
        
        console.log(`[FriendsAPI] Groups resolved: ${groupMap.size}/${groupIdList.length}`);

        // --- THEN FETCH WORLDS (with server cache) ---
        const worldMap = new Map<string, VrcWorldApi>();
        const worldIdList = Array.from(worldIds);
        const uncachedWorldIds: string[] = [];

        for (const wid of worldIdList) {
            const cached = serverWorldCache.get(wid);
            if (cached && (now - cached.cachedAt) < SERVER_CACHE_TTL) {
                worldMap.set(wid, { name: cached.name, thumbnailImageUrl: cached.thumbnailImageUrl, description: cached.description });
            } else {
                uncachedWorldIds.push(wid);
            }
        }

        console.log(`[FriendsAPI] Worlds: ${worldIdList.length} total, ${worldIdList.length - uncachedWorldIds.length} cached, ${uncachedWorldIds.length} to fetch`);

        for (let i = 0; i < uncachedWorldIds.length; i += BATCH_SIZE) {
            const batch = uncachedWorldIds.slice(i, i + BATCH_SIZE);
            await Promise.all(batch.map(async (wid) => {
                try {
                    const wRes = await fetch(`${VRC_API_BASE}/worlds/${wid}`, { headers });
                    if (wRes.ok) {
                        const wData = parseWorld(await wRes.json());
                        if (wData) {
                            worldMap.set(wid, wData);
                            if (wData.name) {
                                serverWorldCache.set(wid, {
                                    name: wData.name,
                                    thumbnailImageUrl: wData.thumbnailImageUrl,
                                    description: typeof wData.description === 'string' ? wData.description : undefined,
                                    cachedAt: Date.now()
                                });
                            }
                        }
                    }
                } catch {
                    console.error(`Failed to fetch world ${wid}`);
                }
            }));

            if (i + BATCH_SIZE < uncachedWorldIds.length) {
                await new Promise(r => setTimeout(r, 100));
            }
        }

        // Collect unique instance locations (for fetching instance user counts)
        const instanceLocations = new Set<string>();
        allActiveFriends.forEach((f) => {
            if (f.location && f.location.startsWith('wrld_') && f.location.includes(':')) {
                instanceLocations.add(f.location);
            }
        });

        // Fetch instance details to get total user count
        const instanceMap = new Map<string, VrcInstanceApi>();
        const instanceList = Array.from(instanceLocations);
        
        console.log(`[FriendsAPI] Fetching info for ${instanceList.length} unique instances`);

        const catalog = await getInstanceCatalog(headers);

        for (let i = 0; i < instanceList.length; i += BATCH_SIZE) {
            const batch = instanceList.slice(i, i + BATCH_SIZE);
            await Promise.all(batch.map(async (loc) => {
                try {
                    const instRes = await fetch(`${VRC_API_BASE}/instances/${loc}`, { headers });
                    if (instRes.ok) {
                        const rawData = await instRes.json();
                        const extras = parseInstanceExtras(rawData, catalog);
                        console.log(`[FriendsAPI] Instance ${loc}: occupancy=${extras.occupancy}, n_users=${extras.n_users}, userCount=${extras.userCount}, capacity=${extras.capacity}`);
                        const occupancy = extras.occupancy ?? extras.n_users ?? extras.userCount;
                        instanceMap.set(loc, {
                            occupancy,
                            n_users: occupancy,
                            userCount: occupancy,
                            capacity: extras.capacity,
                            displayName: extras.displayName || undefined,
                            description: extras.description || undefined,
                            categoryName: extras.categoryName || undefined,
                            vibeNames: extras.vibeNames,
                            languages: extras.languages,
                        });
                    }
                } catch {
                    console.error(`Failed to fetch instance ${loc}`);
                }
            }));

            if (i + BATCH_SIZE < instanceList.length) {
                await new Promise(r => setTimeout(r, 100));
            }
        }

        // Collect instance owner IDs that are not in friends list
        const nonFriendOwnerIds = new Set<string>();
        allActiveFriends.forEach((f) => {
            const instanceInfo = parseLocation(f.location);
            if (instanceInfo.ownerId && !allFriendsMap.has(instanceInfo.ownerId)) {
                nonFriendOwnerIds.add(instanceInfo.ownerId);
            }
        });

        // Fetch non-friend owner info
        const ownerMap = new Map<string, string>(); // userId -> displayName
        const ownerIdList = Array.from(nonFriendOwnerIds);
        
        if (ownerIdList.length > 0) {
            console.log(`[FriendsAPI] Fetching info for ${ownerIdList.length} non-friend instance owners`);
            
            for (let i = 0; i < ownerIdList.length; i += BATCH_SIZE) {
                const batch = ownerIdList.slice(i, i + BATCH_SIZE);
                await Promise.all(batch.map(async (userId) => {
                    try {
                        const userRes = await fetch(`${VRC_API_BASE}/users/${userId}`, { headers });
                        if (userRes.ok) {
                            const userData = parseUser(await userRes.json());
                            if (userData) {
                                ownerMap.set(userId, userData.displayName);
                            }
                        }
                    } catch {
                        console.error(`Failed to fetch user ${userId}`);
                    }
                }));

                if (i + BATCH_SIZE < ownerIdList.length) {
                    await new Promise(r => setTimeout(r, 100));
                }
            }
        }

        // Transform all active friends
        const simplifiedFriends = allActiveFriends.map((f) => {
            let worldName = f.location || 'Unknown';
            let worldImageUrl = null;
            let worldDescription: string | null = null;
            let isPrivate = false;
            const isFavorite = favoriteIds.has(f.id);
            
            // Parse instance info
            const instanceInfo = parseLocation(f.location);
            let ownerName: string | null = null;
            let groupName: string | null = null;
            
            // Get owner name from friends map or non-friend owner map
            if (instanceInfo.ownerId) {
                ownerName = allFriendsMap.get(instanceInfo.ownerId) || ownerMap.get(instanceInfo.ownerId) || null;
            }
            
            // Get group name from group map
            if (instanceInfo.groupId) {
                const gData = groupMap.get(instanceInfo.groupId);
                if (gData) groupName = gData.name || null;
            }

            if (f.location === 'private') {
                isPrivate = true;
                worldName = 'Private World';
            } else if (typeof f.location === 'string' && f.location.startsWith('wrld_')) {
                const wid = f.location.split(':')[0];
                const wData = worldMap.get(wid);

                if (wData) {
                    worldName = wData.name || worldName;
                    worldImageUrl = wData.thumbnailImageUrl;
                    worldDescription = typeof wData.description === 'string' ? wData.description : null;
                }

                if (f.location === 'private') {
                    isPrivate = true;
                }
            } else if (f.location === 'offline') {
                worldName = 'Offline';
            }

            const instData = instanceMap.get(f.location);
            const instanceUserCount = typeof instData?.occupancy === 'number'
                ? instData.occupancy
                : typeof instData?.n_users === 'number'
                    ? instData.n_users
                    : typeof instData?.userCount === 'number' ? instData.userCount : null;
            const instanceCapacity = typeof instData?.capacity === 'number' ? instData.capacity : null;

            const favoriteGroup = favoriteGroups.get(f.id) || null;

            return {
                id: f.id,
                name: f.displayName,
                status: f.status,
                statusMsg: f.statusDescription,
                icon: pickUserImageUrl(f),
                userIcon: pickUserImageUrl(f),
                location: f.location,
                worldName,
                worldImageUrl,
                worldDescription,
                isPrivate,
                isFavorite,
                favoriteGroup,
                instanceType: instanceInfo.instanceType,
                ownerId: instanceInfo.ownerId,
                ownerName,
                groupId: instanceInfo.groupId,
                groupName,
                instanceUserCount,
                instanceCapacity,
                instanceDisplayName: instData?.displayName || null,
                instanceDescription: instData?.description || null,
                instanceCategory: instData?.categoryName || null,
                instanceVibes: instData?.vibeNames || [],
                instanceLanguages: instData?.languages || [],
            };
        });

        // Transform offline favorite friends
        const simplifiedOfflineFriends = offlineFavoriteFriends.map((f) => {
            const favoriteGroup = favoriteGroups.get(f.id) || null;
            const icon = pickUserImageUrl(f);
            return {
                id: f.id,
                name: f.displayName,
                status: 'offline',
                statusMsg: f.statusDescription,
                icon,
                userIcon: icon,
                location: 'offline',
                worldName: 'Offline',
                worldImageUrl: null,
                isPrivate: false,
                isFavorite: true,
                favoriteGroup,
                instanceType: 'Offline',
                ownerId: null,
                ownerName: null,
                groupId: null,
                groupName: null,
                instanceUserCount: null,
                instanceCapacity: null,
                last_login: f.last_login,
                last_activity: f.last_activity,
            };
        });

        return NextResponse.json({ 
            friends: simplifiedFriends,
            offlineFriends: simplifiedOfflineFriends
        });


    } catch (error: unknown) {
        console.error('API Error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}

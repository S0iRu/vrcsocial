'use client';

import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { appendActivityLog, replaceLatestPlacePlaceholder } from '@/lib/activityLog';
import { instanceTypeFromApi, isHiddenPrivateLocation, pickUserImageUrl } from '@/lib/vrcFields';

// Types
export type Friend = {
    id: string;
    displayName?: string;
    name: string;
    userIcon?: string;
    icon?: string;
    status: string;
    statusMsg?: string;
    location: string;
    worldName?: string;
    worldImageUrl?: string;
    worldDescription?: string | null;
    favoriteGroup?: string;
    joinedAt?: number;
    isPrivate?: boolean;
    isFavorite?: boolean;
    instanceType?: string;
    ownerId?: string;
    ownerName?: string;
    groupId?: string;
    groupName?: string;
    instanceUserCount?: number;
    instanceCapacity?: number;
    instanceDisplayName?: string | null;
    instanceDescription?: string | null;
    instanceCategory?: string | null;
    instanceVibes?: string[];
    instanceLanguages?: string[];
    last_login?: string;
    last_activity?: string;
};

type WorldInfo = {
    id: string;
    name: string;
    thumbnailImageUrl?: string;
    /** undefined = not fetched yet (older cache entries); '' = world has no description */
    description?: string;
    cachedAt: number;
};

type GroupInfo = {
    id: string;
    name: string;
    cachedAt: number;
};

export type InstanceGroup = {
    id: string;
    worldName: string;
    instanceType: string;
    region: string;
    userCount: number;
    instanceUserCount?: number;
    instanceCapacity?: number;
    friends: Friend[];
    otherFriends: Friend[];
    minFavoriteGroup: number;
    creatorId?: string;
    creatorName?: string;
    worldImageUrl?: string;
    worldDescription?: string;
    groupId?: string;
    groupName?: string;
    ownerId?: string;
    ownerName?: string;
    instanceDisplayName?: string;
    instanceDescription?: string;
    instanceCategory?: string;
    instanceVibes?: string[];
    instanceLanguages?: string[];
};

type TimestampEntry = {
    location: string;
    joinedAt: number;
};

type ActiveFriendsResponse = {
    friends?: Friend[];
    offlineFriends?: Friend[];
};

type InstanceStats = {
    userCount?: number;
    capacity?: number;
    instanceType?: string;
    ownerId?: string;
    ownerName?: string;
    displayName?: string;
    description?: string;
    categoryName?: string;
    vibeNames?: string[];
    languages?: string[];
};

const WORLD_CACHE_TTL = 24 * 60 * 60 * 1000;
const GROUP_CACHE_TTL = 24 * 60 * 60 * 1000;
const INSTANCE_FETCH_DEBOUNCE = 400;

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

const isTimestampEntry = (value: unknown): value is TimestampEntry => {
    if (!isObject(value)) return false;
    return typeof value.location === 'string' && typeof value.joinedAt === 'number';
};

const isWorldInfo = (value: unknown): value is WorldInfo => {
    if (!isObject(value)) return false;
    return typeof value.id === 'string' && typeof value.name === 'string' && typeof value.cachedAt === 'number';
};

const isGroupInfo = (value: unknown): value is GroupInfo => {
    if (!isObject(value)) return false;
    return typeof value.id === 'string' && typeof value.name === 'string' && typeof value.cachedAt === 'number';
};

const isPrivateLocation = (location: string): boolean =>
    isHiddenPrivateLocation(location);

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

interface FriendsContextType {
    instances: InstanceGroup[];
    onlineFriends: Friend[];
    offlineFriends: Friend[];
    loading: boolean;
    isAuthenticated: boolean;
    lastUpdated: Date | null;
    wsConnectionState: ConnectionState;
    refresh: () => void;
}

const FriendsContext = createContext<FriendsContextType>({
    instances: [],
    onlineFriends: [],
    offlineFriends: [],
    loading: true,
    isAuthenticated: false,
    lastUpdated: null,
    wsConnectionState: 'disconnected',
    refresh: () => { },
});

// Parse instance info from location string
const parseInstanceInfo = (location: string) => {
    if (!location || location === 'offline' || location === 'private' || location === 'traveling') return null;
    const parts = location.split(':');
    if (parts.length < 2) return { name: '', type: 'Public', region: 'US', creatorId: null, groupId: null };

    const raw = parts[1];
    const name = raw.split('~')[0];

    let type = 'Public';
    let creatorId: string | null = null;
    let groupId: string | null = null;

    const usrMatch = raw.match(/\((usr_[^)]+)\)/);
    if (usrMatch) creatorId = usrMatch[1];

    const grpMatch = raw.match(/~group\((grp_[^)]+)\)/);
    if (grpMatch) groupId = grpMatch[1];

    if (raw.includes('~group(')) {
        if (raw.includes('groupAccessType(public)')) type = 'Group Public';
        else if (raw.includes('groupAccessType(plus)')) type = 'Group+';
        else if (raw.includes('groupAccessType(members)')) type = 'Group';
        else type = 'Group';
    } else if (raw.includes('~private(')) {
        type = raw.includes('~canRequestInvite') ? 'Invite+' : 'Invite';
    } else if (raw.includes('~friends(')) {
        type = 'Friends';
    } else if (raw.includes('~hidden(')) {
        type = 'Friends+';
    }

    let region = 'US';
    const regionMatch = raw.match(/~region\(([^)]+)\)/);
    if (regionMatch) {
        const r = regionMatch[1].toLowerCase();
        if (r === 'jp') region = 'JP';
        else if (r === 'eu') region = 'EU';
        else if (r === 'use') region = 'US East';
        else if (r === 'usw') region = 'US West';
    }

    return { name, type, region, creatorId, groupId };
};

// Convert VRChat API instance type to display type
const convertInstanceType = instanceTypeFromApi;

const placeDetail = (location: string, worldName?: string) => {
    if (location === 'private') return 'Private World';
    if (location === 'traveling') return 'Traveling';
    if (location === 'offline') return 'Offline';
    return worldName || 'Online';
};

export const FriendsProvider = ({ children }: { children: React.ReactNode }) => {
    const [instances, setInstances] = useState<InstanceGroup[]>([]);
    const [onlineFriends, setOnlineFriends] = useState<Friend[]>([]);
    const [offlineFriends, setOfflineFriends] = useState<Friend[]>([]);
    const [loading, setLoading] = useState(true);
    const [isAuthenticated, setIsAuthenticated] = useState(false);
    const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
    const [wsConnectionState, setWsConnectionState] = useState<ConnectionState>('disconnected');

    // Refs for data management
    const friendsDataRef = useRef<Map<string, Friend>>(new Map());
    const offlineFriendsRef = useRef<Map<string, Friend>>(new Map());
    const favoriteIdsRef = useRef<Set<string>>(new Set());
    const favoriteGroupsRef = useRef<Map<string, string>>(new Map());
    const locationTimestampsRef = useRef<Map<string, TimestampEntry>>(new Map());
    const worldCacheRef = useRef<Map<string, WorldInfo>>(new Map());
    const groupCacheRef = useRef<Map<string, GroupInfo>>(new Map());
    const eventSourceRef = useRef<EventSource | null>(null);
    const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
    const isFirstLoadRef = useRef(true);
    const lastConnectedRef = useRef<number>(0);
    const pendingInstanceFetchesRef = useRef<Set<string>>(new Set());
    const queuedInstanceFetchesRef = useRef<Set<string>>(new Set());
    const instanceStatsRef = useRef<Map<string, InstanceStats>>(new Map());
    const pendingGroupFetchesRef = useRef<Set<string>>(new Set());

    // Load cached data from localStorage
    useEffect(() => {
        try {
            const savedTimestamps = localStorage.getItem('vrc_location_timestamps');
            if (savedTimestamps) {
                const parsed: unknown = JSON.parse(savedTimestamps);
                if (isObject(parsed)) {
                    Object.entries(parsed).forEach(([id, data]) => {
                        if (isTimestampEntry(data)) {
                            locationTimestampsRef.current.set(id, data);
                        }
                    });
                }
            }

            const savedWorldCache = localStorage.getItem('vrc_world_cache');
            if (savedWorldCache) {
                const parsed: unknown = JSON.parse(savedWorldCache);
                const now = Date.now();
                if (isObject(parsed)) {
                    Object.entries(parsed).forEach(([id, data]) => {
                        if (isWorldInfo(data) && (now - data.cachedAt) < WORLD_CACHE_TTL) {
                            worldCacheRef.current.set(id, data);
                        }
                    });
                }
            }

            const savedGroupCache = localStorage.getItem('vrc_group_cache');
            if (savedGroupCache) {
                const parsed: unknown = JSON.parse(savedGroupCache);
                const now = Date.now();
                if (isObject(parsed)) {
                    Object.entries(parsed).forEach(([id, data]) => {
                        if (isGroupInfo(data) && (now - data.cachedAt) < GROUP_CACHE_TTL) {
                            groupCacheRef.current.set(id, data);
                        }
                    });
                }
            }
        } catch (error: unknown) {
            console.error('[FriendsProvider] Failed to load cached data:', error);
        }
    }, []);

    // Save functions
    const saveTimestamps = useCallback(() => {
        try {
            const obj: Record<string, TimestampEntry> = {};
            locationTimestampsRef.current.forEach((data, id) => obj[id] = data);
            localStorage.setItem('vrc_location_timestamps', JSON.stringify(obj));
        } catch (error: unknown) { console.error('Failed to save timestamps:', error); }
    }, []);

    const saveWorldCache = useCallback(() => {
        try {
            const obj: Record<string, WorldInfo> = {};
            worldCacheRef.current.forEach((data, id) => obj[id] = data);
            localStorage.setItem('vrc_world_cache', JSON.stringify(obj));
        } catch (error: unknown) { console.error('Failed to save world cache:', error); }
    }, []);

    const saveGroupCache = useCallback(() => {
        try {
            const obj: Record<string, GroupInfo> = {};
            groupCacheRef.current.forEach((data, id) => obj[id] = data);
            localStorage.setItem('vrc_group_cache', JSON.stringify(obj));
        } catch (error: unknown) { console.error('Failed to save group cache:', error); }
    }, []);

    // Rebuild offline friends list from ref
    const rebuildOfflineFriends = useCallback(() => {
        const sorted = Array.from(offlineFriendsRef.current.values())
            .sort((a, b) => {
                const aGroup = parseInt(a.favoriteGroup?.replace('group_', '') || '999', 10);
                const bGroup = parseInt(b.favoriteGroup?.replace('group_', '') || '999', 10);
                return aGroup - bGroup;
            });
        setOfflineFriends(sorted);
    }, []);

    // Fetch world info
    const fetchWorldInfo = useCallback(async (worldId: string): Promise<WorldInfo | null> => {
        const cached = worldCacheRef.current.get(worldId);
        if (cached && cached.description !== undefined && (Date.now() - cached.cachedAt) < WORLD_CACHE_TTL) return cached;

        try {
            const res = await fetch(`/api/worlds/${worldId}`, { credentials: 'include' });
            if (res.ok) {
                const data: unknown = await res.json();
                if (!isObject(data) || typeof data.id !== 'string' || typeof data.name !== 'string') {
                    return null;
                }
                const worldInfo: WorldInfo = {
                    id: data.id,
                    name: data.name,
                    thumbnailImageUrl: typeof data.thumbnailImageUrl === 'string' ? data.thumbnailImageUrl : undefined,
                    description: typeof data.description === 'string' ? data.description : '',
                    cachedAt: Date.now()
                };
                worldCacheRef.current.set(worldId, worldInfo);
                saveWorldCache();
                return worldInfo;
            }
        } catch (error: unknown) { console.error(`Failed to fetch world ${worldId}:`, error); }
        return null;
    }, [saveWorldCache]);

    // Fetch group info
    const fetchGroupInfo = useCallback(async (groupId: string): Promise<GroupInfo | null> => {
        const cached = groupCacheRef.current.get(groupId);
        if (cached && (Date.now() - cached.cachedAt) < GROUP_CACHE_TTL) return cached;

        try {
            const res = await fetch(`/api/groups/${groupId}`, { credentials: 'include' });
            if (res.ok) {
                const data: unknown = await res.json();
                if (!isObject(data) || typeof data.name !== 'string') {
                    console.warn(`[FriendsProvider] Group ${groupId}: invalid response (no name)`);
                    return null;
                }
                const groupInfo: GroupInfo = {
                    id: typeof data.id === 'string' ? data.id : groupId,
                    name: data.name,
                    cachedAt: Date.now()
                };
                groupCacheRef.current.set(groupId, groupInfo);
                saveGroupCache();
                return groupInfo;
            }
            console.warn(`[FriendsProvider] Group ${groupId}: HTTP ${res.status}`);
        } catch (error: unknown) { console.error(`Failed to fetch group ${groupId}:`, error); }
        return null;
    }, [saveGroupCache]);

    const rebuildInstancesRef = useRef<() => void>(() => {});
    const fetchInstanceInfoRef = useRef<(location: string) => void>(() => {});

    const fetchInstanceInfo = useCallback((location: string) => {
        if (!location.startsWith('wrld_') || !location.includes(':')) return;
        if (pendingInstanceFetchesRef.current.has(location)) {
            queuedInstanceFetchesRef.current.add(location);
            return;
        }
        pendingInstanceFetchesRef.current.add(location);

        setTimeout(async () => {
            try {
                const res = await fetch(`/api/instances?location=${encodeURIComponent(location)}`, { credentials: 'include' });
                if (res.ok) {
                    const data: unknown = await res.json();
                    if (isObject(data)) {
                        const occupancy = typeof data.occupancy === 'number' ? data.occupancy
                            : typeof data.n_users === 'number' ? data.n_users
                            : typeof data.userCount === 'number' ? data.userCount : undefined;
                        const groupAccessType = typeof data.groupAccessType === 'string' ? data.groupAccessType : undefined;
                        const instanceType = typeof data.type === 'string'
                            ? convertInstanceType(data.type, groupAccessType)
                            : undefined;

                        instanceStatsRef.current.set(location, {
                            userCount: occupancy,
                            capacity: typeof data.capacity === 'number' ? data.capacity : undefined,
                            instanceType,
                            ownerId: typeof data.ownerId === 'string' ? data.ownerId : undefined,
                            ownerName: typeof data.ownerName === 'string' ? data.ownerName : undefined,
                            displayName: typeof data.displayName === 'string' ? data.displayName : undefined,
                            description: typeof data.description === 'string' ? data.description : undefined,
                            categoryName: typeof data.categoryName === 'string' ? data.categoryName : undefined,
                            vibeNames: Array.isArray(data.vibeNames)
                                ? data.vibeNames.filter((item): item is string => typeof item === 'string')
                                : undefined,
                            languages: Array.isArray(data.languages)
                                ? data.languages.filter((item): item is string => typeof item === 'string')
                                : undefined,
                        });
                        rebuildInstancesRef.current();
                    }
                }
            } catch (error: unknown) {
                console.error(`Failed to fetch instance ${location}:`, error);
            } finally {
                pendingInstanceFetchesRef.current.delete(location);
                if (queuedInstanceFetchesRef.current.delete(location)) {
                    fetchInstanceInfoRef.current(location);
                }
            }
        }, INSTANCE_FETCH_DEBOUNCE);
    }, []);
    useEffect(() => {
        fetchInstanceInfoRef.current = fetchInstanceInfo;
    }, [fetchInstanceInfo]);

    // Rebuild instances from friendsDataRef
    const rebuildInstances = useCallback(() => {
        const grouped: Record<string, InstanceGroup> = {};
        const friendMap = new Map<string, string>();
        const now = Date.now();

        friendsDataRef.current.forEach((f, id) => friendMap.set(id, f.name || f.displayName || id));
        const worldDescriptionFor = (f: Friend) => {
            if (f.worldDescription) return f.worldDescription;
            if (!f.location?.startsWith('wrld_')) return undefined;
            return worldCacheRef.current.get(f.location.split(':')[0])?.description || undefined;
        };

        friendsDataRef.current.forEach((f) => {
            const loc = f.location || "offline";
            if (loc === "offline") return;

            // Handle traveling state - group all traveling friends together
            const effectiveLoc = loc === "traveling" ? "traveling" : loc;

            if (!grouped[effectiveLoc]) {
                const info = parseInstanceInfo(loc);
                const stats = instanceStatsRef.current.get(effectiveLoc);
                let ownerName = stats?.ownerName || f.ownerName || undefined;
                if (!ownerName && info?.creatorId) ownerName = friendMap.get(info.creatorId);

                const isTraveling = effectiveLoc === "traveling";
                
                grouped[effectiveLoc] = {
                    id: effectiveLoc,
                    worldName: isTraveling ? "Traveling" : (f.worldName || (isHiddenPrivateLocation(loc) ? "Private World" : `World ${loc.split(':')[0]}`)),
                    worldImageUrl: isTraveling ? undefined : f.worldImageUrl,
                    worldDescription: isTraveling ? undefined : worldDescriptionFor(f),
                    instanceType: isTraveling ? "Traveling" : (info?.type || stats?.instanceType || f.instanceType || "Public"),
                    region: isTraveling ? "" : (isPrivateLocation(loc) ? "" : (info?.region || "US")),
                    userCount: 0,
                    instanceUserCount: isTraveling ? undefined : stats?.userCount,
                    instanceCapacity: isTraveling ? undefined : stats?.capacity,
                    friends: [],
                    otherFriends: [],
                    minFavoriteGroup: 999,
                    creatorId: isTraveling ? undefined : (info?.creatorId ?? undefined),
                    creatorName: isTraveling ? undefined : ownerName,
                    groupId: isTraveling ? undefined : (f.groupId || (info?.groupId ?? undefined)),
                    groupName: isTraveling ? undefined : f.groupName,
                    ownerId: isTraveling ? undefined : (stats?.ownerId || f.ownerId || (info?.creatorId ?? undefined)),
                    ownerName: isTraveling ? undefined : ownerName,
                    instanceDisplayName: isTraveling ? undefined : (stats?.displayName || undefined),
                    instanceDescription: isTraveling ? undefined : (stats?.description || undefined),
                    instanceCategory: isTraveling ? undefined : (stats?.categoryName || undefined),
                    instanceVibes: isTraveling ? undefined : stats?.vibeNames,
                    instanceLanguages: isTraveling ? undefined : stats?.languages,
                };
            } else {
                const g = grouped[effectiveLoc];
                const stats = instanceStatsRef.current.get(effectiveLoc);
                if (f.instanceType && f.instanceType !== 'Public') {
                    g.instanceType = f.instanceType;
                }
                if (!g.worldName || g.worldName.startsWith('World ')) {
                    if (f.worldName && !f.worldName.startsWith('World ')) g.worldName = f.worldName;
                }
                if (!g.worldImageUrl && f.worldImageUrl) g.worldImageUrl = f.worldImageUrl;
                if (!g.worldDescription) g.worldDescription = worldDescriptionFor(f);
                if (stats?.userCount != null) g.instanceUserCount = stats.userCount;
                if (stats?.capacity != null) g.instanceCapacity = stats.capacity;
                if (!g.groupName && f.groupName) g.groupName = f.groupName;
                if (!g.ownerId && (stats?.ownerId || f.ownerId)) g.ownerId = stats?.ownerId || f.ownerId;
                if (!g.ownerName) {
                    g.ownerName = stats?.ownerName || f.ownerName || (g.ownerId ? friendMap.get(g.ownerId) : undefined);
                }
                if (!g.groupId && f.groupId) g.groupId = f.groupId;
                if (g.ownerName) g.creatorName = g.ownerName;
                if (stats?.displayName) g.instanceDisplayName = stats.displayName;
                if (stats?.description) g.instanceDescription = stats.description;
                if (stats?.categoryName) g.instanceCategory = stats.categoryName;
                if (stats?.vibeNames?.length) g.instanceVibes = stats.vibeNames;
                if (stats?.languages?.length) g.instanceLanguages = stats.languages;
            }

            const timestampData = locationTimestampsRef.current.get(f.id);
            const friendWithTimestamp = { ...f, joinedAt: timestampData?.joinedAt || now };

            if (f.isFavorite) {
                grouped[effectiveLoc].friends.push(friendWithTimestamp);
                grouped[effectiveLoc].userCount++;
                if (f.favoriteGroup) {
                    const groupNum = parseInt(f.favoriteGroup.replace('group_', ''), 10);
                    if (!isNaN(groupNum) && groupNum < grouped[effectiveLoc].minFavoriteGroup) {
                        grouped[effectiveLoc].minFavoriteGroup = groupNum;
                    }
                }
            } else {
                grouped[effectiveLoc].otherFriends.push(friendWithTimestamp);
            }
        });

        // Sort friends within each instance: owner first, then by stay duration (longest first)
        Object.values(grouped).forEach(inst => {
            const tracked = inst.friends.length + inst.otherFriends.length;
            if (inst.id !== 'traveling' && !isHiddenPrivateLocation(inst.id)) {
                if (inst.instanceUserCount == null || inst.instanceUserCount < tracked) {
                    inst.instanceUserCount = tracked;
                }
            }
            const sortFriends = (friends: typeof inst.friends) => {
                return friends.sort((a, b) => {
                    const aIsOwner = inst.ownerId && a.id === inst.ownerId;
                    const bIsOwner = inst.ownerId && b.id === inst.ownerId;
                    if (aIsOwner && !bIsOwner) return -1;
                    if (!aIsOwner && bIsOwner) return 1;
                    const aJoined = a.joinedAt || now;
                    const bJoined = b.joinedAt || now;
                    return aJoined - bJoined;
                });
            };
            inst.friends = sortFriends(inst.friends);
            inst.otherFriends = sortFriends(inst.otherFriends);
        });

        const sortedInstances = Object.values(grouped)
            .filter(inst => inst.userCount > 0)
            .sort((a, b) => {
                const aIsHidden = a.id === 'private' || a.worldName === 'Private World';
                const bIsHidden = b.id === 'private' || b.worldName === 'Private World';
                const aIsTraveling = a.id === 'traveling';
                const bIsTraveling = b.id === 'traveling';
                if (aIsTraveling && !bIsTraveling && !bIsHidden) return 1;
                if (!aIsTraveling && bIsTraveling && !aIsHidden) return -1;
                if (aIsTraveling && bIsHidden) return -1;
                if (aIsHidden && bIsTraveling) return 1;
                if (aIsHidden && !bIsHidden) return 1;
                if (!aIsHidden && bIsHidden) return -1;
                if (a.minFavoriteGroup !== b.minFavoriteGroup) return a.minFavoriteGroup - b.minFavoriteGroup;
                if (a.userCount !== b.userCount) return b.userCount - a.userCount;
                if (!aIsHidden && !bIsHidden) {
                    const getOldestFavoriteJoinTime = (inst: typeof a) => {
                        const times = inst.friends.map(f => f.joinedAt || now);
                        return times.length > 0 ? Math.min(...times) : now;
                    };
                    const aOldestJoin = getOldestFavoriteJoinTime(a);
                    const bOldestJoin = getOldestFavoriteJoinTime(b);
                    if (aOldestJoin !== bOldestJoin) return aOldestJoin - bOldestJoin;
                }
                return 0;
            });

        const online: Friend[] = [];
        friendsDataRef.current.forEach((friend) => {
            if (!friend.location || friend.location === 'offline') return;
            const timestamp = locationTimestampsRef.current.get(friend.id);
            online.push({ ...friend, joinedAt: timestamp?.joinedAt });
        });
        setOnlineFriends(online);
        setInstances(sortedInstances);
        setLastUpdated(new Date());
    }, []);
    useEffect(() => {
        rebuildInstancesRef.current = rebuildInstances;
    }, [rebuildInstances]);

    // Enrich friend data with group name and instance info after location change
    const enrichFriendData = useCallback(async (userId: string, location: string) => {
        const info = parseInstanceInfo(location);
        let needsRebuild = false;

        // Resolve group name: use cache first, delay API fetch to avoid rate limits
        if (info?.groupId) {
            const friend = friendsDataRef.current.get(userId);
            if (friend && !friend.groupName) {
                const cached = groupCacheRef.current.get(info.groupId);
                if (cached) {
                    friendsDataRef.current.set(userId, { ...friend, groupName: cached.name });
                    needsRebuild = true;
                } else if (!pendingGroupFetchesRef.current.has(info.groupId)) {
                    pendingGroupFetchesRef.current.add(info.groupId);
                    const groupId = info.groupId;
                    setTimeout(async () => {
                        try {
                            const groupInfo = await fetchGroupInfo(groupId);
                            if (groupInfo) {
                                friendsDataRef.current.forEach((f, id) => {
                                    if (!f.groupName && f.location) {
                                        const fInfo = parseInstanceInfo(f.location);
                                        if (fInfo?.groupId === groupId) {
                                            friendsDataRef.current.set(id, { ...f, groupName: groupInfo.name });
                                        }
                                    }
                                });
                                rebuildInstances();
                            }
                        } finally {
                            pendingGroupFetchesRef.current.delete(groupId);
                        }
                    }, 10000);
                }
            }
        }

        // Fetch instance info for user count and owner
        if (location.startsWith('wrld_') && location.includes(':')) {
            fetchInstanceInfo(location);
        }

        if (needsRebuild) rebuildInstances();
    }, [fetchGroupInfo, fetchInstanceInfo, rebuildInstances]);

    // Fetch initial friends data
    const fetchFriends = useCallback(async () => {
        try {
            const res = await fetch('/api/friends/active', { credentials: 'include' });
            if (res.ok) {
                const data: ActiveFriendsResponse = await res.json();
                setIsAuthenticated(true);
                isAuthenticatedRef.current = true;

                const currentFriendsMap = new Map<string, Friend>();
                (data.friends || []).forEach((f) => {
                    if (f?.id) {
                        currentFriendsMap.set(f.id, f);
                    }
                });

                const now = Date.now();
                let worldCacheChanged = false;

                favoriteIdsRef.current.clear();
                favoriteGroupsRef.current.clear();

                let groupCacheChanged = false;

                currentFriendsMap.forEach((f, id) => {
                    if (f.isFavorite) {
                        favoriteIdsRef.current.add(id);
                        if (f.favoriteGroup) favoriteGroupsRef.current.set(id, f.favoriteGroup);
                    }

                    const existing = locationTimestampsRef.current.get(id);
                    if (!existing || existing.location !== f.location) {
                        locationTimestampsRef.current.set(id, { location: f.location, joinedAt: now });
                    }

                    if (f.location?.startsWith('wrld_') && f.worldName) {
                        const worldId = f.location.split(':')[0];
                        const cachedWorld = worldCacheRef.current.get(worldId);
                        const gainsDescription = typeof f.worldDescription === 'string' && cachedWorld?.description === undefined;
                        if (!cachedWorld || gainsDescription || (now - cachedWorld.cachedAt) > WORLD_CACHE_TTL) {
                            worldCacheRef.current.set(worldId, {
                                id: worldId,
                                name: f.worldName,
                                thumbnailImageUrl: f.worldImageUrl,
                                description: typeof f.worldDescription === 'string' ? f.worldDescription : undefined,
                                cachedAt: now
                            });
                            worldCacheChanged = true;
                        }
                    }

                    // Cache group names from server response
                    if (f.groupId && f.groupName) {
                        const cachedGroup = groupCacheRef.current.get(f.groupId);
                        if (!cachedGroup || (now - cachedGroup.cachedAt) > GROUP_CACHE_TTL) {
                            groupCacheRef.current.set(f.groupId, {
                                id: f.groupId,
                                name: f.groupName,
                                cachedAt: now
                            });
                            groupCacheChanged = true;
                        }
                    }
                });

                const nextStats = new Map<string, InstanceStats>();
                currentFriendsMap.forEach((f) => {
                    if (!f.location?.startsWith('wrld_') || !f.location.includes(':')) return;
                    const prev = nextStats.get(f.location);
                    nextStats.set(f.location, {
                        userCount: f.instanceUserCount ?? prev?.userCount,
                        capacity: f.instanceCapacity ?? prev?.capacity,
                        instanceType: f.instanceType || prev?.instanceType,
                        ownerId: f.ownerId || prev?.ownerId,
                        ownerName: f.ownerName || prev?.ownerName,
                        displayName: f.instanceDisplayName || prev?.displayName,
                        description: f.instanceDescription || prev?.description,
                        categoryName: f.instanceCategory || prev?.categoryName,
                        vibeNames: f.instanceVibes?.length ? f.instanceVibes : prev?.vibeNames,
                        languages: f.instanceLanguages?.length ? f.instanceLanguages : prev?.languages,
                    });
                });
                instanceStatsRef.current = nextStats;

                friendsDataRef.current = currentFriendsMap;
                saveTimestamps();
                if (worldCacheChanged) saveWorldCache();
                if (groupCacheChanged) saveGroupCache();
                rebuildInstances();
                isFirstLoadRef.current = false;

                // Build offline friends ref
                offlineFriendsRef.current.clear();

                (data.offlineFriends || []).forEach((f) => {
                    if (!f?.id) return;
                    offlineFriendsRef.current.set(f.id, {
                        id: f.id,
                        name: f.name || f.displayName || 'Unknown',
                        displayName: f.name || f.displayName,
                        icon: f.icon || f.userIcon,
                        userIcon: f.icon || f.userIcon,
                        status: f.status || 'offline',
                        location: 'offline',
                        worldName: 'Offline',
                        favoriteGroup: f.favoriteGroup,
                        isFavorite: true,
                        last_login: f.last_login,
                        last_activity: f.last_activity,
                    });
                });

                (data.friends || []).forEach((f) => {
                    if (f.isFavorite && f.location === 'offline') {
                        offlineFriendsRef.current.set(f.id, {
                            id: f.id,
                            name: f.name || f.displayName || 'Unknown',
                            displayName: f.name || f.displayName,
                            icon: f.icon || f.userIcon,
                            userIcon: f.icon || f.userIcon,
                            status: f.status || 'active',
                            location: 'offline',
                            worldName: 'Offline',
                            favoriteGroup: f.favoriteGroup,
                            isFavorite: true,
                        });
                    }
                });

                rebuildOfflineFriends();

                // Fill group names from local cache only (server already attempted VRChat API)
                let groupCacheFilled = false;
                friendsDataRef.current.forEach((f, id) => {
                    if (!f.groupName && f.location) {
                        const info = parseInstanceInfo(f.location);
                        if (info?.groupId) {
                            const cached = groupCacheRef.current.get(info.groupId);
                            if (cached) {
                                friendsDataRef.current.set(id, { ...f, groupName: cached.name });
                                groupCacheFilled = true;
                            }
                        }
                    }
                });
                if (groupCacheFilled) rebuildInstances();

            } else {
                setIsAuthenticated(false);
                isAuthenticatedRef.current = false;
                setInstances([]);
                setOnlineFriends([]);
                offlineFriendsRef.current.clear();
                setOfflineFriends([]);
            }
        } catch (error: unknown) {
            console.error(error);
            isAuthenticatedRef.current = false;
            setInstances([]);
            setOnlineFriends([]);
        } finally {
            setLoading(false);
        }
    }, [rebuildInstances, rebuildOfflineFriends, saveTimestamps, saveWorldCache, saveGroupCache, fetchGroupInfo]);

    // Handle SSE events
    const handleSSEEvent = useCallback(async (eventType: string, data: unknown) => {
        if (!isObject(data)) return;
        const now = Date.now();

        switch (eventType) {
            case 'friend-online': {
                const userId = typeof data.userId === 'string' ? data.userId : null;
                const location = typeof data.location === 'string' ? data.location : null;
                const user = isObject(data.user) ? data.user : null;
                if (!userId || !location || !user || typeof user.displayName !== 'string') break;
                const isFavorite = favoriteIdsRef.current.has(userId);
                const favoriteGroup = favoriteGroupsRef.current.get(userId);

                const world = isObject(data.world) ? data.world : null;
                let worldName = typeof world?.name === 'string' ? world.name : undefined;
                let worldImageUrl = typeof world?.thumbnailImageUrl === 'string' ? world.thumbnailImageUrl : undefined;
                const worldDescription = typeof world?.description === 'string' ? world.description : undefined;

                if (!worldName && location.startsWith('wrld_')) {
                    const worldId = location.split(':')[0];
                    const cached = worldCacheRef.current.get(worldId);
                    if (cached) {
                        worldName = cached.name;
                        worldImageUrl = cached.thumbnailImageUrl;
                    }
                    if (!cached || cached.description === undefined) {
                        fetchWorldInfo(worldId).then((info) => {
                            if (!info) return;
                            const friend = friendsDataRef.current.get(userId);
                            if (friend?.location !== location) return;
                            friend.worldName = info.name;
                            friend.worldImageUrl = info.thumbnailImageUrl;
                            friend.worldDescription = info.description;
                            friendsDataRef.current.set(userId, friend);
                            rebuildInstances();
                            if (isFavorite) replaceLatestPlacePlaceholder(userId, info.name);
                        });
                    }
                }

                const info = parseInstanceInfo(location);
                const instanceType = info?.type || 'Public';

                // Resolve group name from cache if available
                let groupName: string | undefined;
                if (info?.groupId) {
                    const cachedGroup = groupCacheRef.current.get(info.groupId);
                    if (cachedGroup) groupName = cachedGroup.name;
                }

                friendsDataRef.current.set(userId, {
                    id: userId,
                    name: user.displayName,
                    status: typeof user.status === 'string' ? user.status : 'active',
                    statusMsg: typeof user.statusDescription === 'string' ? user.statusDescription : undefined,
                    icon: pickUserImageUrl(user) || '',
                    location,
                    worldName: worldName || (location === 'private' ? 'Private World' : undefined),
                    worldImageUrl,
                    worldDescription,
                    isPrivate: isPrivateLocation(location),
                    isFavorite,
                    favoriteGroup,
                    instanceType,
                    ownerId: info?.creatorId ?? undefined,
                    groupId: info?.groupId ?? undefined,
                    groupName,
                });

                locationTimestampsRef.current.set(userId, { location, joinedAt: now });
                saveTimestamps();

                // Remove from offline list
                if (offlineFriendsRef.current.delete(userId)) {
                    rebuildOfflineFriends();
                }

                if (isFavorite) {
                    appendActivityLog({
                        type: 'OnLine',
                        user: user.displayName,
                        userId,
                        detail: placeDetail(location, worldName),
                        status: typeof user.status === 'string' ? user.status : 'active',
                        color: 'text-green-400',
                    });
                }
                rebuildInstances();

                enrichFriendData(userId, location);
                break;
            }

            case 'friend-offline': {
                const userId = typeof data.userId === 'string' ? data.userId : null;
                if (!userId) break;
                const friend = friendsDataRef.current.get(userId);
                const previousLocation = friend?.location;

                if (friend?.isFavorite) {
                    appendActivityLog({
                        type: 'Offline',
                        user: friend.name || friend.displayName || userId,
                        userId,
                        detail: 'Went Offline',
                        status: 'offline',
                        color: 'text-slate-500',
                    });
                    offlineFriendsRef.current.set(userId, {
                        ...friend,
                        location: 'offline',
                        worldName: 'Offline',
                        status: 'offline',
                    });
                    rebuildOfflineFriends();
                }

                friendsDataRef.current.delete(userId);
                locationTimestampsRef.current.delete(userId);
                saveTimestamps();
                rebuildInstances();
                if (previousLocation) fetchInstanceInfo(previousLocation);
                break;
            }

            case 'friend-location': {
                const userId = typeof data.userId === 'string' ? data.userId : null;
                const location = typeof data.location === 'string' ? data.location : null;
                const user = isObject(data.user) ? data.user : null;
                if (!userId || !location || !user || typeof user.displayName !== 'string') break;
                const existingFriend = friendsDataRef.current.get(userId);
                const isFavorite = existingFriend?.isFavorite ?? favoriteIdsRef.current.has(userId);
                const favoriteGroup = existingFriend?.favoriteGroup ?? favoriteGroupsRef.current.get(userId);
                const previousLocation = existingFriend?.location;
                const hasLocationChanged = previousLocation !== location;

                const prevWorldName = existingFriend?.worldName || 'Unknown';

                const world = isObject(data.world) ? data.world : null;
                let worldName = typeof world?.name === 'string' ? world.name : undefined;
                let worldImageUrl = typeof world?.thumbnailImageUrl === 'string' ? world.thumbnailImageUrl : undefined;
                const worldDescription = typeof world?.description === 'string' ? world.description : undefined;

                if (!worldName && location.startsWith('wrld_')) {
                    const worldId = location.split(':')[0];
                    const cached = worldCacheRef.current.get(worldId);
                    if (cached) {
                        worldName = cached.name;
                        worldImageUrl = cached.thumbnailImageUrl;
                    }
                    if (!cached || cached.description === undefined) {
                        fetchWorldInfo(worldId).then((info) => {
                            if (!info) return;
                            const friend = friendsDataRef.current.get(userId);
                            if (friend?.location !== location) return;
                            friend.worldName = info.name;
                            friend.worldImageUrl = info.thumbnailImageUrl;
                            friend.worldDescription = info.description;
                            friendsDataRef.current.set(userId, friend);
                            rebuildInstances();
                            if (isFavorite) replaceLatestPlacePlaceholder(userId, info.name);
                        });
                    }
                }

                const info = parseInstanceInfo(location);
                const instanceType = info?.type || 'Public';

                // Resolve group name from cache if available
                let groupName: string | undefined;
                if (info?.groupId) {
                    const cachedGroup = groupCacheRef.current.get(info.groupId);
                    if (cachedGroup) groupName = cachedGroup.name;
                }

                // Handle offline transition for favorites
                if (location === 'offline' && isFavorite) {
                    offlineFriendsRef.current.set(userId, {
                        ...existingFriend,
                        id: userId,
                        name: user.displayName,
                        location: 'offline',
                        worldName: 'Offline',
                        status: typeof user.status === 'string' ? user.status : existingFriend?.status || 'offline',
                        isFavorite: true,
                        favoriteGroup,
                    });
                    rebuildOfflineFriends();
                } else if (offlineFriendsRef.current.delete(userId)) {
                    rebuildOfflineFriends();
                }

                friendsDataRef.current.set(userId, {
                    ...existingFriend,
                    id: userId,
                    name: user.displayName,
                    status: (typeof user.status === 'string' && user.status) || existingFriend?.status || 'active',
                    statusMsg: (typeof user.statusDescription === 'string' && user.statusDescription) || existingFriend?.statusMsg,
                    icon: pickUserImageUrl(user) || existingFriend?.icon || '',
                    location,
                    worldName: worldName || (location === 'private' ? 'Private World' : undefined),
                    worldImageUrl,
                    worldDescription,
                    isPrivate: isPrivateLocation(location),
                    isFavorite,
                    favoriteGroup,
                    instanceType,
                    ownerId: info?.creatorId ?? undefined,
                    ownerName: hasLocationChanged ? undefined : existingFriend?.ownerName,
                    groupId: info?.groupId ?? undefined,
                    groupName: hasLocationChanged ? (groupName || undefined) : (groupName || existingFriend?.groupName),
                    instanceUserCount: hasLocationChanged ? undefined : existingFriend?.instanceUserCount,
                    instanceCapacity: hasLocationChanged ? undefined : existingFriend?.instanceCapacity,
                    instanceDisplayName: hasLocationChanged ? undefined : existingFriend?.instanceDisplayName,
                    instanceDescription: hasLocationChanged ? undefined : existingFriend?.instanceDescription,
                    instanceCategory: hasLocationChanged ? undefined : existingFriend?.instanceCategory,
                    instanceVibes: hasLocationChanged ? undefined : existingFriend?.instanceVibes,
                    instanceLanguages: hasLocationChanged ? undefined : existingFriend?.instanceLanguages,
                });

                if (hasLocationChanged) {
                    locationTimestampsRef.current.set(userId, { location, joinedAt: now });
                    saveTimestamps();
                    if (previousLocation && previousLocation !== location) {
                        fetchInstanceInfo(previousLocation);
                    }
                }

                if (isFavorite && hasLocationChanged) {
                    const status = (typeof user.status === 'string' && user.status) || existingFriend?.status || 'active';
                    if (location === 'offline') {
                        appendActivityLog({
                            type: 'Offline',
                            user: user.displayName,
                            userId,
                            detail: 'Went Offline',
                            status: 'offline',
                            color: 'text-slate-500',
                        });
                    } else {
                        const logDetail = `${prevWorldName} → ${placeDetail(location, worldName)}`;
                        appendActivityLog({
                            type: 'GPS',
                            user: user.displayName,
                            userId,
                            detail: logDetail,
                            status,
                            color: 'text-orange-400',
                        });
                    }
                }
                rebuildInstances();

                if (hasLocationChanged && location !== 'offline' && location !== 'private' && location !== 'traveling') {
                    enrichFriendData(userId, location);
                }
                break;
            }

            case 'friend-update': {
                const userId = typeof data.userId === 'string' ? data.userId : null;
                const user = isObject(data.user) ? data.user : null;
                if (!userId || !user || typeof user.displayName !== 'string') break;
                const existingFriend = friendsDataRef.current.get(userId);

                const newIcon = pickUserImageUrl(user) || undefined;
                const newStatus = typeof user.status === 'string' ? user.status : undefined;
                const newStatusMsg = typeof user.statusDescription === 'string' ? user.statusDescription : undefined;

                if (existingFriend) {
                    const isFavorite = existingFriend.isFavorite;
                    const prevStatus = existingFriend.status;
                    const prevStatusMsg = existingFriend.statusMsg;

                    if (isFavorite && prevStatus && newStatus && prevStatus !== newStatus) {
                        appendActivityLog({
                            type: 'Status',
                            user: user.displayName,
                            userId,
                            detail: `${prevStatus} → ${newStatus}`,
                            status: newStatus,
                            color: 'text-cyan-400',
                        });
                    }

                    if (isFavorite && prevStatusMsg !== (newStatusMsg ?? existingFriend.statusMsg) && (newStatusMsg ?? existingFriend.statusMsg)) {
                        appendActivityLog({
                            type: 'StatusMsg',
                            user: user.displayName,
                            userId,
                            detail: newStatusMsg ?? existingFriend.statusMsg ?? '',
                            status: newStatus || existingFriend.status,
                            color: 'text-purple-400',
                        });
                    }

                    friendsDataRef.current.set(userId, {
                        ...existingFriend,
                        name: user.displayName,
                        status: newStatus || existingFriend.status,
                        statusMsg: newStatusMsg ?? existingFriend.statusMsg,
                        icon: newIcon || existingFriend.icon,
                    });
                    rebuildInstances();
                }

                // Also update offline friends ref
                const offlineFriend = offlineFriendsRef.current.get(userId);
                if (offlineFriend) {
                    offlineFriendsRef.current.set(userId, {
                        ...offlineFriend,
                        name: user.displayName,
                        displayName: user.displayName,
                        status: newStatus || offlineFriend.status,
                        statusMsg: newStatusMsg ?? offlineFriend.statusMsg,
                        icon: newIcon || offlineFriend.icon,
                        userIcon: newIcon || offlineFriend.userIcon,
                    });
                    rebuildOfflineFriends();
                }
                break;
            }

            case 'friend-active': {
                // friend-active uses 'userid' (lowercase d) and has no location
                const userId = typeof data.userid === 'string' ? data.userid
                    : typeof data.userId === 'string' ? data.userId
                    : null;
                const user = isObject(data.user) ? data.user : null;
                if (!userId || !user) break;

                // Web active only - update status if friend is already tracked
                const existing = friendsDataRef.current.get(userId);
                if (existing) {
                    const newStatus = typeof user.status === 'string' ? user.status : undefined;
                    if (newStatus && newStatus !== existing.status) {
                        friendsDataRef.current.set(userId, { ...existing, status: newStatus });
                        rebuildInstances();
                    }
                }
                break;
            }

            case 'friend-add': {
                const userId = typeof data.userId === 'string' ? data.userId : null;
                const user = isObject(data.user) ? data.user : null;
                if (!userId) break;

                if (user && typeof user.displayName === 'string') {
                    const location = typeof user.location === 'string' ? user.location : 'offline';
                    if (location !== 'offline') {
                        friendsDataRef.current.set(userId, {
                            id: userId,
                            name: user.displayName,
                            status: typeof user.status === 'string' ? user.status : 'active',
                            location,
                            isFavorite: favoriteIdsRef.current.has(userId),
                            favoriteGroup: favoriteGroupsRef.current.get(userId),
                            icon: pickUserImageUrl(user) || '',
                        });
                        rebuildInstances();
                    }
                }
                break;
            }

            case 'friend-delete': {
                const userId = typeof data.userId === 'string' ? data.userId : null;
                if (!userId) break;
                const previousLocation = friendsDataRef.current.get(userId)?.location;

                friendsDataRef.current.delete(userId);
                locationTimestampsRef.current.delete(userId);
                if (offlineFriendsRef.current.delete(userId)) {
                    rebuildOfflineFriends();
                }
                favoriteIdsRef.current.delete(userId);
                favoriteGroupsRef.current.delete(userId);
                saveTimestamps();
                rebuildInstances();
                if (previousLocation) fetchInstanceInfo(previousLocation);
                break;
            }
        }
    }, [rebuildInstances, rebuildOfflineFriends, saveTimestamps, fetchWorldInfo, enrichFriendData, fetchInstanceInfo]);

    // Ref for fetchFriends to avoid stale closures in connectSSE
    const fetchFriendsRef = useRef(fetchFriends);
    useEffect(() => {
        fetchFriendsRef.current = fetchFriends;
    }, [fetchFriends]);

    // Track authentication state for SSE management (ref to avoid stale closures)
    const isAuthenticatedRef = useRef(false);
    // Effects below read this ref. Updating it here keeps logout/login visible before they run.
    // eslint-disable-next-line react-hooks/immutability, react-hooks/refs -- ref mirrors state for async SSE callbacks
    isAuthenticatedRef.current = isAuthenticated;

    // Disconnect SSE
    const disconnectSSE = useCallback(() => {
        if (reconnectTimeoutRef.current) {
            clearTimeout(reconnectTimeoutRef.current);
            reconnectTimeoutRef.current = null;
        }
        if (eventSourceRef.current) {
            eventSourceRef.current.close();
            eventSourceRef.current = null;
        }
        setWsConnectionState('disconnected');
    }, []);

    const connectSSERef = useRef<() => void>(() => {});

    // Connect to SSE
    const connectSSE = useCallback(() => {
        if (!isAuthenticatedRef.current) {
            console.log('[FriendsProvider] Not authenticated, skipping SSE connection');
            return;
        }

        if (eventSourceRef.current) {
            eventSourceRef.current.close();
        }

        console.log('[FriendsProvider] Connecting to SSE...');
        setWsConnectionState('connecting');

        const eventSource = new EventSource('/api/friends/stream');
        eventSourceRef.current = eventSource;

        eventSource.addEventListener('connected', () => {
            console.log('[FriendsProvider] SSE connected');
            setWsConnectionState('connected');

            const now = Date.now();
            if (lastConnectedRef.current > 0 && now - lastConnectedRef.current > 30_000) {
                fetchFriendsRef.current();
            }
            lastConnectedRef.current = now;
        });

        eventSource.addEventListener('disconnected', () => {
            console.log('[FriendsProvider] SSE disconnected');
            setWsConnectionState('disconnected');
        });

        eventSource.addEventListener('error', () => {
            if (!isAuthenticatedRef.current) {
                disconnectSSE();
                return;
            }
            console.log('[FriendsProvider] SSE error, will reconnect...');
            setWsConnectionState('reconnecting');
            
            if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
            reconnectTimeoutRef.current = setTimeout(() => {
                if (isAuthenticatedRef.current) {
                    console.log('[FriendsProvider] Attempting SSE reconnect...');
                    connectSSERef.current();
                }
            }, 5000);
        });

        // Friend events (friend-active handled separately, not normalized to friend-online)
        const friendEvents = ['friend-online', 'friend-offline', 'friend-location', 'friend-update', 'friend-active', 'friend-add', 'friend-delete'];
        friendEvents.forEach(eventType => {
            eventSource.addEventListener(eventType, (e: MessageEvent) => {
                try {
                    const eventData = JSON.parse(e.data);
                    handleSSEEvent(eventType, eventData);
                } catch (err) {
                    console.error(`[FriendsProvider] Failed to parse ${eventType} event:`, err);
                }
            });
        });

        eventSource.onerror = () => {
            if (!isAuthenticatedRef.current) {
                disconnectSSE();
                return;
            }
            console.log('[FriendsProvider] EventSource error, reconnecting...');
            eventSource.close();
            setWsConnectionState('reconnecting');
            
            if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
            reconnectTimeoutRef.current = setTimeout(() => {
                if (isAuthenticatedRef.current) {
                    connectSSERef.current();
                }
            }, 5000);
        };

    }, [handleSSEEvent, disconnectSSE]);

    useEffect(() => {
        connectSSERef.current = connectSSE;
    }, [connectSSE]);

    // Update auth ref when state changes and manage SSE connection
    useEffect(() => {
        if (!isAuthenticated && eventSourceRef.current) {
            console.log('[FriendsProvider] User logged out, disconnecting SSE');
            disconnectSSE();
        }
    }, [isAuthenticated, disconnectSSE]);

    // Initialize and auto-reload every 5 minutes
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- initial friend load starts the SSE session
        fetchFriends().then(() => {
            if (isAuthenticatedRef.current) {
                connectSSE();
            }
        });

        let isFetching = false;
        const intervalId = setInterval(async () => {
            if (isAuthenticatedRef.current && !isFetching) {
                isFetching = true;
                try {
                    await fetchFriendsRef.current();
                } finally {
                    isFetching = false;
                }
            }
        }, 300_000);

        return () => {
            clearInterval(intervalId);
            disconnectSSE();
        };
    }, [fetchFriends, connectSSE, disconnectSSE]);

    return (
        <FriendsContext.Provider value={{
            instances,
            onlineFriends,
            offlineFriends,
            loading,
            isAuthenticated,
            lastUpdated,
            wsConnectionState,
            refresh: fetchFriends
        }}>
            {children}
        </FriendsContext.Provider>
    );
};

export const useFriends = () => useContext(FriendsContext);

import { useCallback } from 'react';
import { API_URL, fetchWithAuth } from '../utils/api';

export const useApi = () => {
    const fetchApi = useCallback(async (endpoint: string, options: RequestInit = {}) => {
        const baseUrl = (API_URL || '').replace(/\/$/, '');
        const path = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
        return fetch(`${baseUrl}${path}`, options);
    }, []);

    return fetchApi;
};

export const useAuthApi = () => {
    const fetchAuthApi = useCallback(async (endpoint: string, options: RequestInit = {}) => {
        const baseUrl = (API_URL || '').replace(/\/$/, '');
        const path = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
        return fetchWithAuth(`${baseUrl}${path}`, options);
    }, []);

    return fetchAuthApi;
};

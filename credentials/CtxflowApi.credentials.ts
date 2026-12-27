import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	Icon,
	INodeProperties,
} from 'n8n-workflow';

import { BASE_URL_SUFFIX } from '../nodes/Ctxflow/baseUrl';

export class CtxflowApi implements ICredentialType {
	name = 'ctxflowApi';

	// The product name is written in lower case.
	// eslint-disable-next-line n8n-nodes-base/cred-class-field-display-name-miscased
	displayName = 'ctxflow API';

	icon: Icon = { light: 'file:../icons/ctxflow.svg', dark: 'file:../icons/ctxflow.dark.svg' };

	documentationUrl =
		'https://github.com/ctxflow-sh/n8n-nodes-ctxflow?tab=readme-ov-file#credential';

	properties: INodeProperties[] = [
		{
			displayName: 'Server URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://app.ctxflow.sh',
			description: 'Address of your ctxflow server',
		},
		{
			displayName: 'Ingest Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: `={{$credentials.baseUrl.trim().replace(/${BASE_URL_SUFFIX.source}/, "")}}`,
			url: '/v1/whoami',
		},
	};
}

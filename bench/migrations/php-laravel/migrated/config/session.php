<?php

// The original keeps sessions in files: no table is added to the existing database.
return [
    'driver' => 'file',
    'lifetime' => 120,
    'files' => storage_path('framework/sessions'),
    'lottery' => [2, 100],
    'cookie' => 'library_session',
    'path' => '/',
    'http_only' => true,
    'same_site' => 'lax',
    'serialization' => 'json',
];

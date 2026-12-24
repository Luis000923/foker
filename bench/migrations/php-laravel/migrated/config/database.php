<?php

return [
    'default' => 'mysql',
    'connections' => [
        'mysql' => [
            'driver' => 'mysql',
            'host' => env('DEMO_DB_HOST'),
            'port' => env('DEMO_DB_PORT'),
            'database' => env('DEMO_DB_NAME'),
            'username' => env('DEMO_DB_USER'),
            'password' => env('DEMO_DB_PASSWORD'),
            'charset' => 'utf8mb4',
            'collation' => 'utf8mb4_0900_ai_ci',
            'strict' => true,
        ],
    ],
];
